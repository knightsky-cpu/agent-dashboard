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

// MintTicket's refusals that callers tell apart: the session is gone (expired,
// rotated, revoked or killed), or it already holds its outstanding tickets.
// Any other error is a server failure.
var (
	ErrSessionUnavailable = errors.New("session unavailable")
	ErrTicketLimit        = errors.New("outstanding ticket limit")
)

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
	mu     sync.Mutex
	config Config
	state  *tableState
}

// tableState is available only during with or a synchronous state method call.
// State methods receive Table only for its immutable config and timer entry.
type tableState struct {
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
	return &Table{config: config, state: &tableState{sessions: make(map[string]*entry), tickets: make(map[string]*ticket)}}, nil
}

// with is the sole owner of the mutex and state pointer. State is borrowed
// synchronously; helpers and callbacks must never retain that borrow.
func (t *Table) with(fn func(s *tableState)) {
	t.mu.Lock()
	defer t.mu.Unlock()
	fn(t.state)
}

type endings struct {
	ids       []string
	callbacks []func(string)
}

// Snapshot under with, then invoke after it has released the lock. Defers in
// the public wrappers preserve this order even when a protected seam panics.
func (s *tableState) snapshot(ended *endings) {
	if len(ended.ids) > 0 {
		ended.callbacks = append(ended.callbacks, s.callbacks...)
	}
}
func (ended *endings) finish() {
	for _, id := range ended.ids {
		for _, callback := range ended.callbacks {
			callback(id)
		}
	}
}

func (t *Table) Create(deviceID string) (result Session, err error) {
	t.with(func(s *tableState) {
		result, err = s.create(t, deviceID)
	})
	return
}

// Allowed observes validity without extending idle time.
func (t *Table) Allowed(id string) (allowed bool) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		allowed = s.allowed(t, id, &ended)
	})
	return
}

// Touch records client input; output uses Allowed.
func (t *Table) Touch(id string) (allowed bool) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		allowed = s.touch(t, id, &ended)
	})
	return
}

func (t *Table) Get(id string) (result Session, found bool) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		result, found = s.get(t, id, &ended)
	})
	return
}

// OnEnd registers a synchronous, reentrant notification after invalidation.
func (t *Table) OnEnd(callback func(string)) {
	if callback == nil {
		return
	}
	t.with(func(s *tableState) {
		s.onEnd(t, callback)
	})
}

// Rotate requires an already verified ceremony and preserves absolute expiry.
func (t *Table) Rotate(id string, reason Rotation) (result Session, err error) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		result, err = s.rotate(t, id, reason, &ended)
	})
	return
}

func (t *Table) Revoke(id string) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		s.revoke(t, id, &ended)
	})
}

// RevokeDevice is trusted: authenticated wiring must enforce D7r.
func (t *Table) RevokeDevice(deviceID string) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		s.revokeDevice(t, deviceID, &ended)
	})
}

func (t *Table) Kill() {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		s.kill(t, &ended)
	})
}

func (t *Table) ClearKill() {
	t.with(func(s *tableState) {
		s.clearKill(t)
	})
}

func (t *Table) MintTicket(id string) (value string, err error) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		value, err = s.mintTicket(t, id, &ended)
	})
	return
}

func (t *Table) UseTicket(id, value string) (allowed bool) {
	var ended endings
	defer ended.finish()
	t.with(func(s *tableState) {
		defer s.snapshot(&ended)
		allowed = s.useTicket(t, id, value, &ended)
	})
	return
}

// NewBootstrap is LOCAL ONLY, for the future sudo-gated enrolment path.
func (t *Table) NewBootstrap() (value string, err error) {
	t.with(func(s *tableState) {
		value, err = s.newBootstrap(t)
	})
	return
}

func (s *tableState) tokenLocked(t *Table) (string, error) {
	for range 8 {
		var raw [32]byte
		if _, err := io.ReadFull(t.config.Random, raw[:]); err != nil {
			return "", errors.New("entropy unavailable")
		}
		id := base64.RawURLEncoding.EncodeToString(raw[:])
		_, sessionExists := s.sessions[id]
		_, ticketExists := s.tickets[id]
		codeExists := s.bootstrap != nil && subtle.ConstantTimeCompare(s.bootstrap.digest[:], codeDigest(id)) == 1
		if !sessionExists && !ticketExists && !codeExists {
			return id, nil
		}
	}
	return "", errors.New("entropy collision")
}

func (s *tableState) recordLocked(t *Table, kind audit.Kind, item Session, route audit.Route, reason audit.Reason) {
	if t.config.Audit != nil {
		_ = t.config.Audit.Record(kind, item.ID, item.DeviceID, route, reason)
	}
}

func (s *tableState) endLocked(t *Table, id string, reason audit.Reason, ended *endings) {
	item, exists := s.sessions[id]
	if !exists {
		return
	}
	delete(s.sessions, id)
	ended.ids = append(ended.ids, id)
	for value, grant := range s.tickets {
		if grant.sessionID == id {
			s.dropTicketLocked(t, value)
		}
	}
	if item.timer != nil {
		item.timer.Stop()
	}
	s.recordLocked(t, audit.SessionEnded, item.Session, audit.SessionRoute, reason)
}

func (s *tableState) validLocked(t *Table, id string, now time.Time, ended *endings) *entry {
	item := s.sessions[id]
	if item != nil && (!now.Before(item.Created.Add(t.config.AbsoluteTTL)) || !now.Before(item.LastUsed.Add(t.config.IdleTTL))) {
		s.endLocked(t, id, audit.Expired, ended)
		return nil
	}
	return item
}

func (s *tableState) armLocked(t *Table, item *entry) {
	if item.timer != nil {
		item.timer.Stop()
	}
	deadline := item.Created.Add(t.config.AbsoluteTTL)
	if idle := item.LastUsed.Add(t.config.IdleTTL); idle.Before(deadline) {
		deadline = idle
	}
	item.timer = t.config.AfterFunc(deadline.Sub(t.config.Now()), func() {
		var ended endings
		defer ended.finish()
		t.with(func(s *tableState) {
			defer s.snapshot(&ended)
			if s.sessions[item.ID] != item {
				return
			}
			if s.validLocked(t, item.ID, t.config.Now(), &ended) != nil {
				s.armLocked(t, item)
			}
		})
	})
}

func (s *tableState) create(t *Table, deviceID string) (Session, error) {
	if s.killed {
		return Session{}, errors.New("kill switch active")
	}
	if deviceID == "" {
		return Session{}, errors.New("device required")
	}
	id, err := s.tokenLocked(t)
	if err != nil {
		return Session{}, err
	}
	now := t.config.Now()
	item := &entry{Session: Session{ID: id, DeviceID: deviceID, Created: now, LastUsed: now}}
	s.sessions[id] = item
	s.armLocked(t, item)
	s.recordLocked(t, audit.SessionCreated, item.Session, audit.SessionRoute, audit.NoReason)
	return item.Session, nil
}

// Allowed checks validity without refreshing activity. Output-side checks must
// never keep an idle session alive. Expiry still invalidates and fires OnEnd.
func (s *tableState) allowed(t *Table, id string, ended *endings) bool {
	return s.validLocked(t, id, t.config.Now(), ended) != nil
}

// Touch records client input and refreshes only the idle deadline of a live
// session. The wiring pass must call this on lane W's client input frames;
// output frames use Allowed. Neither method revives an ended session.
func (s *tableState) touch(t *Table, id string, ended *endings) bool {
	now := t.config.Now()
	item := s.validLocked(t, id, now, ended)
	if item == nil {
		return false
	}
	item.LastUsed = now
	s.armLocked(t, item)
	return true
}

// Get observes metadata without refreshing the idle deadline.
func (s *tableState) get(t *Table, id string, ended *endings) (Session, bool) {
	item := s.validLocked(t, id, t.config.Now(), ended)
	if item == nil {
		return Session{}, false
	}
	return item.Session, true
}

func (s *tableState) onEnd(t *Table, callback func(string)) {
	if callback == nil {
		return
	}
	s.callbacks = append(s.callbacks, callback)
}

type Rotation uint8

const (
	StepUpRotation Rotation = iota
	PairingRotation
)

// Rotate preserves the original absolute deadline. Pairing preserves step-up
// metadata; a successful new step-up records its own time. Neither function
// verifies a ceremony: the trusted wiring caller must do that first.
func (s *tableState) rotate(t *Table, id string, reason Rotation, ended *endings) (Session, error) {
	if reason != StepUpRotation && reason != PairingRotation {
		return Session{}, errors.New("invalid rotation")
	}
	now := t.config.Now()
	old := s.validLocked(t, id, now, ended)
	if old == nil {
		return Session{}, ErrSessionUnavailable
	}
	nextID, err := s.tokenLocked(t)
	if err != nil {
		return Session{}, err
	}
	next := &entry{Session: old.Session}
	next.ID = nextID
	next.LastUsed = now
	if reason == StepUpRotation {
		next.StepUp = now
	}
	s.endLocked(t, id, audit.Rotated, ended)
	s.sessions[nextID] = next
	s.armLocked(t, next)
	s.recordLocked(t, audit.SessionRotated, next.Session, audit.SessionRoute, audit.Rotated)
	return next.Session, nil
}

func (s *tableState) revoke(t *Table, id string, ended *endings) {
	s.endLocked(t, id, audit.Revoked, ended)
}

// RevokeDevice is a trusted operation. The future authenticated revocation
// handler must enforce D7r's fresh step-up before revoking another device.
func (s *tableState) revokeDevice(t *Table, deviceID string, ended *endings) {
	for id, item := range s.sessions {
		if item.DeviceID == deviceID {
			s.endLocked(t, id, audit.Revoked, ended)
		}
	}
}

func (s *tableState) kill(t *Table, ended *endings) {
	s.killed = true
	s.dropBootstrapLocked(t)
	for id := range s.sessions {
		s.endLocked(t, id, audit.Killed, ended)
	}
	s.recordLocked(t, audit.KillSwitch, Session{}, audit.KillRoute, audit.Killed)
}

// ClearKill permits new sessions but never restores old ones. Only the local
// trusted control path may call it; there is no HTTP handler in this package.
func (s *tableState) clearKill(t *Table) {
	s.killed = false
	s.recordLocked(t, audit.KillSwitch, Session{}, audit.KillRoute, audit.Cleared)
}

func (s *tableState) dropTicketLocked(t *Table, value string) {
	if grant := s.tickets[value]; grant != nil {
		if grant.timer != nil {
			grant.timer.Stop()
		}
		delete(s.tickets, value)
	}
}

// MintTicket fails closed at four live, unconsumed tickets per session. Existing
// tickets stay valid; consumption or expiry frees capacity. The sweep also
// reclaims expired tickets when their timer callbacks have not run yet. Ticket
// traffic is not client input and does not refresh the session idle deadline.
func (s *tableState) mintTicket(t *Table, id string, ended *endings) (string, error) {
	now := t.config.Now()
	item := s.validLocked(t, id, now, ended)
	if item == nil {
		return "", ErrSessionUnavailable
	}
	outstanding := 0
	for value, grant := range s.tickets {
		if !now.Before(grant.expires) {
			s.dropTicketLocked(t, value)
		} else if grant.sessionID == id {
			outstanding++
		}
	}
	if outstanding >= maxOutstandingTickets {
		return "", ErrTicketLimit
	}
	value, err := s.tokenLocked(t)
	if err != nil {
		return "", err
	}
	grant := &ticket{sessionID: id, expires: now.Add(t.config.TicketTTL)}
	s.tickets[value] = grant
	grant.timer = t.config.AfterFunc(t.config.TicketTTL, func() {
		t.with(func(s *tableState) {
			if s.tickets[value] == grant {
				s.dropTicketLocked(t, value)
			}
		})
	})
	s.recordLocked(t, audit.TicketMinted, item.Session, audit.TicketRoute, audit.NoReason)
	return value, nil
}

// UseTicket burns a known ticket on its first presentation, even with a wrong
// session ID. It cannot be replayed or transferred to a different session.
// Consuming a ticket does not refresh idle time; only Touch records client input.
func (s *tableState) useTicket(t *Table, id, value string, ended *endings) bool {
	grant := s.tickets[value]
	if grant == nil {
		return false
	}
	s.dropTicketLocked(t, value)
	now := t.config.Now()
	item := s.validLocked(t, id, now, ended)
	if grant.sessionID != id || !now.Before(grant.expires) || item == nil {
		return false
	}
	s.recordLocked(t, audit.TicketUsed, item.Session, audit.TicketRoute, audit.NoReason)
	return true
}

func codeDigest(value string) []byte { digest := sha256.Sum256([]byte(value)); return digest[:] }

func (s *tableState) dropBootstrapLocked(t *Table) {
	if s.bootstrap != nil && s.bootstrap.timer != nil {
		s.bootstrap.timer.Stop()
	}
	s.bootstrap = nil
}

// NewBootstrap is LOCAL ONLY: the future sudo-gated enrolment path may call it,
// never a remote unauthenticated handler. The code is returned once and only its
// digest remains in memory. Local re-bootstrap invalidates any previous code.
func (s *tableState) newBootstrap(t *Table) (string, error) {
	if s.killed {
		return "", errors.New("kill switch active")
	}
	value, err := s.tokenLocked(t)
	if err != nil {
		return "", err
	}
	s.dropBootstrapLocked(t)
	code := &bootstrap{expires: t.config.Now().Add(t.config.BootstrapTTL), remaining: t.config.BootstrapAttempts}
	copy(code.digest[:], codeDigest(value))
	s.bootstrap = code
	code.timer = t.config.AfterFunc(t.config.BootstrapTTL, func() {
		t.with(func(s *tableState) {
			if s.bootstrap == code {
				s.dropBootstrapLocked(t)
			}
		})
	})
	return value, nil
}

func (t *Table) UseBootstrap(value string) bool {
	// Hash first so the security comparison always receives two 32-byte values,
	// independent of the supplied string's length. No string equality is used.
	digest := codeDigest(value)
	var valid bool
	t.with(func(s *tableState) {
		code := s.bootstrap
		if code == nil || s.killed {
			return
		}
		matches := subtle.ConstantTimeCompare(code.digest[:], digest) == 1
		code.remaining--
		valid = matches && t.config.Now().Before(code.expires)
		if valid || code.remaining == 0 || !t.config.Now().Before(code.expires) {
			s.dropBootstrapLocked(t)
		}
	})
	return valid
}
