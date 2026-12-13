package agent

// Phase B (docs/briefs/pb-owner-pass.md): the agent verifies the owner. It
// pins the owner's keys in owner.json and refuses every attach and end that
// a pinned key's pass and that pass's session key's tab do not authorize.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

const (
	ownerFile = "owner.json"
	// A tab nonce is remembered for nonceTTL; at most maxNonces at once.
	nonceTTL  = 5 * time.Minute
	maxNonces = 4096
)

// pinState is what the session found in owner.json when it began.
type pinState int

const (
	pinNone   pinState = iota // no owner.json: the first owners frame pins
	pinHeld                   // owner.json holds keys (perhaps none)
	pinDenied                 // owner.json is damaged, or was removed mid-session: trust nothing
)

// ownerPins is the session's view of owner.json, under its own lock.
type ownerPins struct {
	mu    sync.Mutex
	state pinState
	keys  []agentproto.OwnerKey
	// first: no owners frame has been taken on this connection yet.
	first bool
}

type savedOwners struct {
	Version int                   `json:"version"`
	Keys    []agentproto.OwnerKey `json:"keys"`
}

// checkKeys: every key valid, none twice.
func checkKeys(keys []agentproto.OwnerKey) bool {
	seen := make(map[string]bool, len(keys))
	for _, k := range keys {
		c, err := k.Canonical()
		if err != nil || seen[string(c)] {
			return false
		}
		seen[string(c)] = true
	}
	return true
}

// loadOwners reads owner.json: ok false when there is none. It refuses
// anything but a regular 0600 file owned by this user, opened without
// following a symlink, holding exactly one strict version-1 object.
func loadOwners(dir string) ([]agentproto.OwnerKey, bool, error) {
	if err := stateDir(dir, false); err != nil {
		return nil, false, err
	}
	refused := errors.New("owner.json must be a 0600 file owned by this user")
	f, err := os.OpenFile(filepath.Join(filepath.Clean(dir), ownerFile), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, refused
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, false, refused
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if info.Mode() != 0o600 || !ok || st.Uid != uint32(os.Getuid()) {
		return nil, false, refused
	}
	b, err := io.ReadAll(io.LimitReader(f, agentproto.MaxFrame+1))
	if err != nil || len(b) > agentproto.MaxFrame {
		return nil, false, errors.New("owner.json is damaged")
	}
	var in savedOwners
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(&in) != nil || in.Version != 1 || in.Keys == nil || !checkKeys(in.Keys) {
		return nil, false, errors.New("owner.json is damaged")
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, false, errors.New("owner.json is damaged")
	}
	return in.Keys, true, nil
}

// saveOwners writes owner.json atomically, as the agent key is written: the
// rename replaces whatever entry is there and never writes through a link.
func saveOwners(dir string, keys []agentproto.OwnerKey) error {
	b, err := json.Marshal(savedOwners{Version: 1, Keys: keys})
	if err != nil {
		return err
	}
	return saveKey(filepath.Join(filepath.Clean(dir), ownerFile), b)
}

// Repin forgets the pinned owner keys: the next connection pins again.
func Repin(dir string) error {
	if err := stateDir(dir, false); err != nil {
		if errors.Is(err, ErrNoKey) {
			return errors.New("no state folder here: nothing is enrolled")
		}
		return err
	}
	err := os.Remove(filepath.Join(filepath.Clean(dir), ownerFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// ownersBegin reads owner.json as a connection starts.
func (a *Agent) ownersBegin() {
	keys, ok, err := loadOwners(a.config.StateDir)
	p := &a.owner
	p.mu.Lock()
	defer p.mu.Unlock()
	p.first, p.keys = true, nil
	switch {
	case err != nil:
		p.state = pinDenied
		a.config.Log("owner keys refused (" + err.Error() + "); no shell will be opened until labterm-agent repin")
	case !ok:
		p.state = pinNone
	default:
		p.state, p.keys = pinHeld, keys
	}
}

// ownerStatus is the hello's owner field: the pinned set's fingerprint, or
// nothing while unpinned or refused.
func (a *Agent) ownerStatus() string {
	p := &a.owner
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state != pinHeld {
		return ""
	}
	return agentproto.Fingerprint(p.keys)
}

func canonical(k agentproto.OwnerKey) string {
	c, _ := k.Canonical()
	return string(c)
}

// ownerFileCheck is what owner.json holds against the session's pinned keys.
type ownerFileCheck int

const (
	ownerFileGone    ownerFileCheck = iota // missing or damaged: the session is denied
	ownerFileSame                          // the same set as the session holds
	ownerFileDiffers                       // a valid but different set
)

// recheckOwners loads owner.json with the same checks as at connection start
// and compares it with the pinned keys. p.mu must be held and p.state must be
// pinHeld. A missing or damaged file moves the session to the denied state
// with no keys. A different set changes nothing: keys are never adopted from
// the file mid-connection.
func (a *Agent) recheckOwners(p *ownerPins) ownerFileCheck {
	keys, ok, err := loadOwners(a.config.StateDir)
	if err != nil || !ok {
		p.state, p.keys = pinDenied, nil
		return ownerFileGone
	}
	if sameOwnerSet(keys, p.keys) {
		return ownerFileSame
	}
	return ownerFileDiffers
}

// sameOwnerSet: the two lists hold exactly the same keys. Order is ignored
// and nil equals empty. The keys are compared whole, never by fingerprint.
func sameOwnerSet(a, b []agentproto.OwnerKey) bool {
	if len(a) != len(b) {
		return false
	}
	in := make(map[string]bool, len(a))
	for _, k := range a {
		in[canonical(k)] = true
	}
	for _, k := range b {
		if !in[canonical(k)] {
			return false
		}
	}
	return true
}

// ownersFrame takes the hub's owners frame. Unpinned, the connection's first
// good frame is pinned as-is. Pinned, keys the hub no longer lists are
// removed, and a listed key is added only when an endorsement by a key that
// stays pinned verifies as a version 2 approve proof by a device key over
// the endorse statement for its key and label (PBc); any other endorsement
// is skipped, never fatal. Additions repeat until none is left, so a chain
// works within one frame. An empty set therefore never grows again.
func (a *Agent) ownersFrame(o *agentproto.Owners) {
	p := &a.owner
	p.mu.Lock()
	defer p.mu.Unlock()
	if o == nil || !checkKeys(o.Keys) {
		a.config.Log("the hub sent owner keys the protocol refuses")
		return
	}
	first := p.first
	p.first = false
	switch p.state {
	case pinNone:
		if !first {
			return
		}
		keys := append([]agentproto.OwnerKey{}, o.Keys...)
		if err := saveOwners(a.config.StateDir, keys); err != nil {
			a.config.Log("could not save owner keys: " + err.Error())
			return
		}
		p.state, p.keys = pinHeld, keys
		a.config.Log("owner keys pinned")
		return
	case pinDenied:
		return
	}
	// owner.json is the truth: removed (repin) or damaged since the
	// session began, trust nothing until the next connection.
	if a.recheckOwners(p) == ownerFileGone {
		return
	}
	listed := make(map[string]agentproto.OwnerKey, len(o.Keys))
	for _, k := range o.Keys {
		listed[canonical(k)] = k
	}
	kept := make(map[string]bool)
	var next []agentproto.OwnerKey
	for _, k := range p.keys {
		if _, ok := listed[canonical(k)]; ok {
			kept[canonical(k)] = true
			next = append(next, k)
		}
	}
	for added := true; added; {
		added = false
		for _, e := range o.Endorsements {
			c := canonical(e.Key)
			if _, ok := listed[c]; !ok || kept[c] || !kept[canonical(e.By)] {
				continue
			}
			st, err := agentproto.EndorseStatementV2(a.origin, e.Key, e.Label)
			if err != nil || !agentproto.VerifyOwnerProof(agentproto.PurposeApprove, a.origin, e.By, e.Proof, st) {
				continue
			}
			kept[c] = true
			next = append(next, listed[c])
			added = true
		}
	}
	if next == nil {
		next = []agentproto.OwnerKey{}
	}
	if sameOwnerSet(next, p.keys) {
		return
	}
	if err := saveOwners(a.config.StateDir, next); err != nil {
		a.config.Log("could not save owner keys: " + err.Error())
		return
	}
	p.keys = next
}

func (a *Agent) now() time.Time { return a.config.Now() }

// authorize is item 6: the pass's proof by a pinned key, the pass's origin
// and expiry, the tab by the pass's session key for this purpose, machine
// and shell, its time within TabWindow, and its nonce unseen for nonceTTL
// (remembered only once everything else holds; when the cache is full of
// unexpired nonces, refused rather than evicted).
func (a *Agent) authorize(f agentproto.Frame, purpose, shell string) bool {
	if f.Proof == nil || f.Tab == nil {
		return false
	}
	pass, err := agentproto.ParsePass(f.Pass)
	now := a.now()
	if err != nil || pass.Origin != a.origin || !pass.Current(now) {
		return false
	}
	if !a.ownerProves(*f.Proof, []byte(f.Pass)) {
		return false
	}
	if !agentproto.VerifyTab(pass, purpose, a.config.Machine, shell, *f.Tab) {
		return false
	}
	// In whole milliseconds, the tab's own unit.
	if d, w := now.UnixMilli()-f.Tab.Ts, agentproto.TabWindow.Milliseconds(); d > w || d < -w {
		return false
	}
	// The nonce cache is lost on restart: a statement signed before this
	// process started could be a replay of one the last process accepted.
	// A clock stepped back after the start lowers the start, so a time sync
	// correction does not refuse every tab until true time catches up.
	a.startMu.Lock()
	if now.UnixMilli() < a.started.UnixMilli() {
		a.started = now.Round(0)
	}
	started := a.started
	a.startMu.Unlock()
	if f.Tab.Ts < started.UnixMilli() {
		return false
	}
	return a.useNonce(f.Tab.Nonce, now)
}

// ownerProves: a pinned key the proof names verifies it as an unlock proof
// of the pass (PBc: a device key's version 2 unlock message, or a passkey's
// assertion).
func (a *Agent) ownerProves(proof agentproto.OwnerProof, statement []byte) bool {
	p := &a.owner
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state != pinHeld {
		return false
	}
	// owner.json is the truth on every proof, not only on an owners frame:
	// a repin takes effect at once, and a hand edit never widens trust.
	if a.recheckOwners(p) != ownerFileSame {
		return false
	}
	for _, k := range p.keys {
		// VerifyOwnerProof refuses a proof that does not name k.
		if agentproto.VerifyOwnerProof(agentproto.PurposeUnlock, a.origin, k, proof, statement) {
			return true
		}
	}
	return false
}

// useNonce records a tab nonce, refusing one seen within nonceTTL.
func (a *Agent) useNonce(nonce string, now time.Time) bool {
	a.nonceMu.Lock()
	defer a.nonceMu.Unlock()
	for n, at := range a.nonces {
		if now.Sub(at) >= nonceTTL {
			delete(a.nonces, n)
		}
	}
	if _, seen := a.nonces[nonce]; seen || len(a.nonces) >= maxNonces {
		return false
	}
	a.nonces[nonce] = now
	return true
}
