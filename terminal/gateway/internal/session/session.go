// Package session owns terminal sessions, socket tickets and local bootstrap codes.
package session

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"sync"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

type Timer interface{ Stop() bool }
type Config struct {
	AbsoluteTTL, IdleTTL, TicketTTL, BootstrapTTL time.Duration
	BootstrapAttempts                             int
	Now                                           func() time.Time
	AfterFunc                                     func(time.Duration, func()) Timer
	Random                                        io.Reader
	Audit                                         *audit.Log
}
type Session struct {
	ID, DeviceID              string
	Created, LastUsed, StepUp time.Time
}
type entry struct {
	Session
	timer Timer
}
type ticket struct {
	sessionID string
	expires   time.Time
	timer     Timer
}

const maxOutstandingTickets = 4

type bootstrap struct {
	digest    [32]byte
	expires   time.Time
	remaining int
	timer     Timer
}

// Table serialises state changes, entropy reads and audit writes. End callbacks
// run synchronously after invalidation and outside the lock, so they may close
// sockets and call back into the table. Timer callbacks use the same path.
type Table struct {
	mu        sync.Mutex
	config    Config
	sessions  map[string]*entry
	callbacks []func(string)
	killed    bool
	tickets   map[string]*ticket
	bootstrap *bootstrap
}

func New(config Config) (*Table, error) {
	if config.AbsoluteTTL <= 0 || config.IdleTTL <= 0 || config.TicketTTL <= 0 || config.TicketTTL > time.Minute || config.BootstrapTTL <= 0 || config.BootstrapTTL > 10*time.Minute || config.BootstrapAttempts < 1 || config.BootstrapAttempts > 10 || (config.Now == nil) != (config.AfterFunc == nil) {
		return nil, errors.New("invalid session configuration")
	}
	if config.Now == nil {
		config.Now = time.Now
		config.AfterFunc = func(d time.Duration, f func()) Timer { return time.AfterFunc(d, f) }
	}
	if config.Random == nil {
		config.Random = rand.Reader
	}
	return &Table{config: config, sessions: make(map[string]*entry), tickets: make(map[string]*ticket)}, nil
}

func (t *Table) tokenLocked() (string, error) {
	for range 8 {
		var raw [32]byte
		if _, err := io.ReadFull(t.config.Random, raw[:]); err != nil {
			return "", errors.New("entropy unavailable")
		}
		id := base64.RawURLEncoding.EncodeToString(raw[:])
		_, sessionExists := t.sessions[id]
		_, ticketExists := t.tickets[id]
		codeExists := t.bootstrap != nil && subtle.ConstantTimeCompare(t.bootstrap.digest[:], codeDigest(id)) == 1
		if !sessionExists && !ticketExists && !codeExists {
			return id, nil
		}
	}
	return "", errors.New("entropy collision")
}

func (t *Table) recordLocked(kind audit.Kind, item Session, route audit.Route, reason audit.Reason) {
	if t.config.Audit != nil {
		_ = t.config.Audit.Record(kind, item.ID, item.DeviceID, route, reason)
	}
}

func (t *Table) finish(ended *[]string) {
	var callbacks []func(string)
	if len(*ended) > 0 {
		callbacks = append(callbacks, t.callbacks...)
	}
	t.mu.Unlock()
	for _, id := range *ended {
		for _, callback := range callbacks {
			callback(id)
		}
	}
}

func (t *Table) endLocked(id string, reason audit.Reason, ended *[]string) {
	item, exists := t.sessions[id]
	if !exists {
		return
	}
	delete(t.sessions, id)
	for value, grant := range t.tickets {
		if grant.sessionID == id {
			t.dropTicketLocked(value)
		}
	}
	if item.timer != nil {
		item.timer.Stop()
	}
	t.recordLocked(audit.SessionEnded, item.Session, audit.SessionRoute, reason)
	*ended = append(*ended, id)
}

func (t *Table) validLocked(id string, now time.Time, ended *[]string) *entry {
	item := t.sessions[id]
	if item != nil && (!now.Before(item.Created.Add(t.config.AbsoluteTTL)) || !now.Before(item.LastUsed.Add(t.config.IdleTTL))) {
		t.endLocked(id, audit.Expired, ended)
		return nil
	}
	return item
}

func (t *Table) armLocked(item *entry) {
	if item.timer != nil {
		item.timer.Stop()
	}
	deadline := item.Created.Add(t.config.AbsoluteTTL)
	if idle := item.LastUsed.Add(t.config.IdleTTL); idle.Before(deadline) {
		deadline = idle
	}
	item.timer = t.config.AfterFunc(deadline.Sub(t.config.Now()), func() {
		t.mu.Lock()
		var ended []string
		defer t.finish(&ended)
		if t.sessions[item.ID] != item {
			return
		}
		if t.validLocked(item.ID, t.config.Now(), &ended) != nil {
			t.armLocked(item)
		}
	})
}

func (t *Table) Create(deviceID string) (Session, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.killed {
		return Session{}, errors.New("kill switch active")
	}
	if deviceID == "" {
		return Session{}, errors.New("device required")
	}
	id, err := t.tokenLocked()
	if err != nil {
		return Session{}, err
	}
	now := t.config.Now()
	item := &entry{Session: Session{ID: id, DeviceID: deviceID, Created: now, LastUsed: now}}
	t.sessions[id] = item
	t.armLocked(item)
	t.recordLocked(audit.SessionCreated, item.Session, audit.SessionRoute, audit.NoReason)
	return item.Session, nil
}

// Allowed checks validity without refreshing activity. Output-side checks must
// never keep an idle session alive. Expiry still invalidates and fires OnEnd.
func (t *Table) Allowed(id string) bool {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	return t.validLocked(id, t.config.Now(), &ended) != nil
}

// Touch records client input and refreshes only the idle deadline of a live
// session. The wiring pass must call this on lane W's client input frames;
// output frames use Allowed. Neither method revives an ended session.
func (t *Table) Touch(id string) bool {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	now := t.config.Now()
	item := t.validLocked(id, now, &ended)
	if item == nil {
		return false
	}
	item.LastUsed = now
	t.armLocked(item)
	return true
}

// Get observes metadata without refreshing the idle deadline.
func (t *Table) Get(id string) (Session, bool) {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	item := t.validLocked(id, t.config.Now(), &ended)
	if item == nil {
		return Session{}, false
	}
	return item.Session, true
}

func (t *Table) OnEnd(callback func(string)) {
	if callback == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.callbacks = append(t.callbacks, callback)
}

type Rotation uint8

const (
	StepUpRotation Rotation = iota
	PairingRotation
)

// Rotate preserves the original absolute deadline. Pairing preserves step-up
// metadata; a successful new step-up records its own time. Neither function
// verifies a ceremony: the trusted wiring caller must do that first.
func (t *Table) Rotate(id string, reason Rotation) (Session, error) {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	if reason != StepUpRotation && reason != PairingRotation {
		return Session{}, errors.New("invalid rotation")
	}
	now := t.config.Now()
	old := t.validLocked(id, now, &ended)
	if old == nil {
		return Session{}, errors.New("session unavailable")
	}
	nextID, err := t.tokenLocked()
	if err != nil {
		return Session{}, err
	}
	next := &entry{Session: old.Session}
	next.ID = nextID
	next.LastUsed = now
	if reason == StepUpRotation {
		next.StepUp = now
	}
	t.endLocked(id, audit.Rotated, &ended)
	t.sessions[nextID] = next
	t.armLocked(next)
	t.recordLocked(audit.SessionRotated, next.Session, audit.SessionRoute, audit.Rotated)
	return next.Session, nil
}

func (t *Table) Revoke(id string) {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	t.endLocked(id, audit.Revoked, &ended)
}

// RevokeDevice is a trusted operation. The future authenticated revocation
// handler must enforce D7r's fresh step-up before revoking another device.
func (t *Table) RevokeDevice(deviceID string) {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	for id, item := range t.sessions {
		if item.DeviceID == deviceID {
			t.endLocked(id, audit.Revoked, &ended)
		}
	}
}

func (t *Table) Kill() {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	t.killed = true
	t.dropBootstrapLocked()
	for id := range t.sessions {
		t.endLocked(id, audit.Killed, &ended)
	}
	t.recordLocked(audit.KillSwitch, Session{}, audit.KillRoute, audit.Killed)
}

// ClearKill permits new sessions but never restores old ones. Only the local
// trusted control path may call it; there is no HTTP handler in this package.
func (t *Table) ClearKill() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.killed = false
	t.recordLocked(audit.KillSwitch, Session{}, audit.KillRoute, audit.Cleared)
}

func (t *Table) dropTicketLocked(value string) {
	if grant := t.tickets[value]; grant != nil {
		if grant.timer != nil {
			grant.timer.Stop()
		}
		delete(t.tickets, value)
	}
}

// MintTicket fails closed at four live, unconsumed tickets per session. Existing
// tickets stay valid; consumption or expiry frees capacity. The sweep also
// reclaims expired tickets when their timer callbacks have not run yet. Ticket
// traffic is not client input and does not refresh the session idle deadline.
func (t *Table) MintTicket(id string) (string, error) {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	now := t.config.Now()
	item := t.validLocked(id, now, &ended)
	if item == nil {
		return "", errors.New("session unavailable")
	}
	outstanding := 0
	for value, grant := range t.tickets {
		if !now.Before(grant.expires) {
			t.dropTicketLocked(value)
		} else if grant.sessionID == id {
			outstanding++
		}
	}
	if outstanding >= maxOutstandingTickets {
		return "", errors.New("outstanding ticket limit")
	}
	value, err := t.tokenLocked()
	if err != nil {
		return "", err
	}
	grant := &ticket{sessionID: id, expires: now.Add(t.config.TicketTTL)}
	t.tickets[value] = grant
	grant.timer = t.config.AfterFunc(t.config.TicketTTL, func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.tickets[value] == grant {
			t.dropTicketLocked(value)
		}
	})
	t.recordLocked(audit.TicketMinted, item.Session, audit.TicketRoute, audit.NoReason)
	return value, nil
}

// UseTicket burns a known ticket on its first presentation, even with a wrong
// session ID. It cannot be replayed or transferred to a different session.
// Consuming a ticket does not refresh idle time; only Touch records client input.
func (t *Table) UseTicket(id, value string) bool {
	t.mu.Lock()
	var ended []string
	defer t.finish(&ended)
	grant := t.tickets[value]
	if grant == nil {
		return false
	}
	t.dropTicketLocked(value)
	now := t.config.Now()
	item := t.validLocked(id, now, &ended)
	if grant.sessionID != id || !now.Before(grant.expires) || item == nil {
		return false
	}
	t.recordLocked(audit.TicketUsed, item.Session, audit.TicketRoute, audit.NoReason)
	return true
}

func codeDigest(value string) []byte { digest := sha256.Sum256([]byte(value)); return digest[:] }

func (t *Table) dropBootstrapLocked() {
	if t.bootstrap != nil && t.bootstrap.timer != nil {
		t.bootstrap.timer.Stop()
	}
	t.bootstrap = nil
}

// NewBootstrap is LOCAL ONLY: the future sudo-gated enrolment path may call it,
// never a remote unauthenticated handler. The code is returned once and only its
// digest remains in memory. Local re-bootstrap invalidates any previous code.
func (t *Table) NewBootstrap() (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.killed {
		return "", errors.New("kill switch active")
	}
	value, err := t.tokenLocked()
	if err != nil {
		return "", err
	}
	t.dropBootstrapLocked()
	code := &bootstrap{expires: t.config.Now().Add(t.config.BootstrapTTL), remaining: t.config.BootstrapAttempts}
	copy(code.digest[:], codeDigest(value))
	t.bootstrap = code
	code.timer = t.config.AfterFunc(t.config.BootstrapTTL, func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.bootstrap == code {
			t.dropBootstrapLocked()
		}
	})
	return value, nil
}

func (t *Table) UseBootstrap(value string) bool {
	// Hash first so the security comparison always receives two 32-byte values,
	// independent of the supplied string's length. No string equality is used.
	digest := codeDigest(value)
	t.mu.Lock()
	defer t.mu.Unlock()
	code := t.bootstrap
	if code == nil || t.killed {
		return false
	}
	matches := subtle.ConstantTimeCompare(code.digest[:], digest) == 1
	code.remaining--
	valid := matches && t.config.Now().Before(code.expires)
	if valid || code.remaining == 0 || !t.config.Now().Before(code.expires) {
		t.dropBootstrapLocked()
	}
	return valid
}
