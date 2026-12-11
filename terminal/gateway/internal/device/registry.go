// Package device owns in-memory terminal enrollment and device authorization.
// Wiring must use Registry.Kill and ClearKill exclusively. Lock order is always
// registry then session. Session OnEnd callbacks (and session audit writers)
// must never call the Registry: session calls may run under its lock. Registry
// audit writes run after unlocking. Clocks and entropy readers run under lock
// and must not reenter. Expired grants/challenges are swept on registry traffic.
package device

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"math/big"
	"sync"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

type Ceremony string

const (
	Register  Ceremony = "register"
	Assert    Ceremony = "assert"
	DeviceKey Ceremony = "devicekey"
)

// Binding names exactly one server-issued session or enrollment grant.
// Binding says what a challenge belongs to: a session, a grant, or (SignIn) no
// one yet, for a paired device signing in again. Exactly one is set.
type Binding struct {
	SessionID, GrantID string
	SignIn             bool
}
type Device struct {
	ID, Label  string
	IssuerID   string // Empty for local bootstrap enrollment.
	Created    time.Time
	Passkeys   []webauthn.Credential
	DeviceKeys []*ecdsa.PublicKey
	Revoked    bool
	// Root: the device was paired before Phase B, when devices.json was
	// migrated to version 2 (PB, Q3), or it was enrolled into a registry with
	// no devices at all (PBb F7). Endorsements are other devices' owner
	// proofs for this device's keys (owners.go).
	Root         bool
	Endorsements []agentproto.Endorsement
}
type Config struct {
	Sessions *session.Table
	WebAuthn webauthn.Config
	Now      func() time.Time
	Random   io.Reader
	Audit    *audit.Log
	// Saved is the durable state from an earlier run: nil for none (a fresh
	// start); anything else, even empty, must decode in full or New fails. Save
	// receives the new durable state whenever it changes; see state.go.
	Saved []byte
	Save  func([]byte) error
}
type Registry struct {
	mu       sync.Mutex
	config   Config
	verifier *webauthn.Verifier
	state    *registryState
}
type grant struct {
	expires time.Time
	issuer  string
}
type pending struct {
	binding  Binding
	ceremony Ceremony
	deviceID string
	expires  time.Time
	source   string // a sign-in challenge's requesting peer (gateway-3)
}
type registryState struct {
	codes       map[string]pairingCode
	failures    int
	lockedUntil time.Time
	killed      bool
	devices     map[string]*Device
	usedIDs     map[string]bool // Tombstones survive Reset: a device ID is never reused.
	grants      map[[32]byte]grant
	challenges  map[[32]byte]pending
	saved       []byte    // The durable state last handed to Config.Save (state.go).
	unsaved     bool      // The durable state differs from saved after a failed save (DS1).
	tried       time.Time // When a save was last attempted, on the registry's clock.
	dropped     int       // Stored endorsements the load dropped (PBc, state.go).
}

func New(c Config) (*Registry, error) {
	if c.Sessions == nil {
		return nil, errors.New("device: sessions required")
	}
	v, err := webauthn.NewVerifier(c.WebAuthn)
	if err != nil {
		return nil, err
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.Random == nil {
		c.Random = rand.Reader
	}
	st := &registryState{codes: make(map[string]pairingCode), devices: make(map[string]*Device), usedIDs: make(map[string]bool), grants: make(map[[32]byte]grant), challenges: make(map[[32]byte]pending)}
	// Nil means no file; anything else, even empty, must decode in full.
	if c.Saved != nil {
		devices, used, killed, dropped, err := decodeStateDropping(c.Saved, c.WebAuthn.Origin)
		if err != nil {
			return nil, err
		}
		st.devices, st.usedIDs, st.killed, st.dropped = devices, used, killed, dropped
		if killed {
			c.Sessions.Kill()
		}
	}
	// What is in memory now is what is on disk (or nothing to save yet),
	// unless the load dropped endorsements: the file still holds them, so
	// the next save writes it without them.
	st.saved = encodeState(st.devices, st.usedIDs, st.killed)
	if st.dropped > 0 {
		st.saved = bytes.Clone(c.Saved)
	}
	return &Registry{config: c, verifier: v, state: st}, nil
}

// with is the sole mutex/state owner. Each exported operation borrows exactly
// once; state helpers take this borrow and never acquire another. The borrow is
// synchronous and must not escape. Session calls stay here through commit.
// Kill and ClearKill keep their ordered handoff to the session table outside it.
// A borrow first retries an unsaved state when one is due (DS1, state.go).
func (r *Registry) with(fn func(*registryState)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.state.retry(r)
	fn(r.state)
}

// Unsaved reports whether durable state is waiting for a save that failed.
func (r *Registry) Unsaved() (out bool) {
	r.with(func(s *registryState) { out = s.unsaved })
	return
}
func (s *registryState) prepare(r *Registry) error {
	if s.killed {
		return errors.New("device: killed")
	}
	s.sweep(r)
	return nil
}
func (s *registryState) sweep(r *Registry) {
	now := r.config.Now()
	for id, code := range s.codes {
		if !now.Before(code.expires) {
			delete(s.codes, id)
		}
	}
	for id, g := range s.grants {
		if !now.Before(g.expires) {
			delete(s.grants, id)
		}
	}
	for id, ch := range s.challenges {
		expired := !now.Before(ch.expires)
		if ch.binding.GrantID != "" {
			_, ok := s.grants[sha256.Sum256([]byte(ch.binding.GrantID))]
			expired = expired || !ok
		}
		if ch.binding.SessionID != "" {
			_, ok := r.config.Sessions.Get(ch.binding.SessionID)
			expired = expired || !ok
		}
		if expired {
			delete(s.challenges, id)
		}
	}
}
func (s *registryState) token(r *Registry, n int, exists func(string) bool) (string, error) {
	for range 8 {
		b := make([]byte, n)
		if _, err := io.ReadFull(r.config.Random, b); err != nil {
			return "", errors.New("device: entropy")
		}
		id := base64.RawURLEncoding.EncodeToString(b)
		if !exists(id) {
			return id, nil
		}
	}
	return "", errors.New("device: entropy collision")
}
func (r *Registry) BeginEnrollment(code string) (value string, err error) {
	r.with(func(s *registryState) {
		if err = s.prepare(r); err != nil {
			return
		}
		if !r.config.Sessions.UseBootstrap(code) {
			err = errors.New("device: bootstrap")
			return
		}
		var e error
		value, e = s.token(r, 32, func(id string) bool { _, ok := s.grants[sha256.Sum256([]byte(id))]; return ok })
		if e != nil {
			err = e
			return
		}
		s.grants[sha256.Sum256([]byte(value))] = grant{expires: r.config.Now().Add(10 * time.Minute)}
		return
	})
	return
}
func (s *registryState) deviceSession(r *Registry, id string) (*Device, session.Session, error) {
	item, ok := r.config.Sessions.Get(id)
	if !ok {
		return nil, session.Session{}, errors.New("device: session")
	}
	d := s.devices[item.DeviceID]
	if d == nil || d.Revoked {
		return nil, session.Session{}, errors.New("device: revoked")
	}
	return d, item, nil
}
func (r *Registry) Challenge(b Binding, c Ceremony) (value []byte, err error) {
	r.with(func(s *registryState) {
		if err = s.prepare(r); err != nil {
			return
		}
		// Sign-in challenges come only from SignInChallenge, never mixed with a session or grant.
		if b.SignIn || (b.SessionID == "") == (b.GrantID == "") {
			err = errors.New("device: binding")
			return
		}
		if c != Register && c != Assert && c != DeviceKey {
			err = errors.New("device: ceremony")
			return
		}
		deviceID := ""
		if b.GrantID != "" {
			gr, ok := s.validGrant(r, b.GrantID)
			if !ok {
				err = errors.New("device: grant")
				return
			}
			if c != Register && !(gr.issuer != "" && c == DeviceKey) {
				err = errors.New("device: ceremony")
				return
			}
		} else {
			d, _, e := s.deviceSession(r, b.SessionID)
			if e != nil {
				err = e
				return
			}
			deviceID = d.ID
		}
		count := 0
		for _, ch := range s.challenges {
			if ch.binding == b {
				count++
			}
		}
		if count >= 4 {
			err = errors.New("device: challenge limit")
			return
		}
		for range 8 {
			raw := make([]byte, 32)
			if _, e := io.ReadFull(r.config.Random, raw); e != nil {
				err = errors.New("device: entropy")
				return
			}
			id := sha256.Sum256(raw)
			if _, exists := s.challenges[id]; exists {
				continue
			}
			s.challenges[id] = pending{b, c, deviceID, r.config.Now().Add(2 * time.Minute), ""}
			value = raw
			return
		}
		err = errors.New("device: entropy collision")
		return
	})
	return
}

// A known challenge is burned on first presentation, including wrong bindings
// or failed verification. Enrollment grants are likewise burned on an attempt.
func (s *registryState) take(r *Registry, b Binding, c Ceremony, raw []byte) error {
	id := sha256.Sum256(raw)
	ch, ok := s.challenges[id]
	delete(s.challenges, id)
	if len(raw) != 32 || !ok || ch.binding != b || ch.ceremony != c || !r.config.Now().Before(ch.expires) {
		return errors.New("device: challenge")
	}
	return nil
}
func validLabel(label string) bool {
	if len(label) < 1 || len(label) > 40 {
		return false
	}
	for _, ch := range label {
		if !(ch >= 'A' && ch <= 'Z' || ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == ' ' || ch == '.' || ch == '_' || ch == '-') {
			return false
		}
	}
	return true
}
func (r *Registry) FinishEnrollment(g, label string, ch, cd, ao []byte) (device Device, item session.Session, err error) {
	defer func() {
		if err == nil {
			r.record(audit.DeviceEnrolled, item.ID, device.ID, audit.NoReason)
		}
	}()
	r.with(func(s *registryState) {
		defer s.persist(r)
		if err = s.prepare(r); err != nil {
			return
		}
		id := sha256.Sum256([]byte(g))
		gr, ok := s.validGrant(r, g)
		// An invalid grant has no authority to consume any challenge, including
		// the session-bound challenges whose GrantID is empty.
		if !ok || gr.issuer != "" {
			err = errors.New("device: grant")
			return
		}
		delete(s.grants, id)
		e := s.take(r, Binding{GrantID: g}, Register, ch)
		for id, p := range s.challenges {
			if p.binding.GrantID == g {
				delete(s.challenges, id)
			}
		}
		if e != nil {
			err = e
			return
		}
		if !validLabel(label) {
			err = errors.New("device: label")
			return
		}
		cred, e := r.verifier.VerifyRegistration(ch, cd, ao)
		if e != nil {
			err = e
			return
		}
		if s.hasCredential(cred.ID) {
			err = errors.New("device: duplicate credential")
			return
		}
		if !s.ownersFit("", &Device{Passkeys: []webauthn.Credential{cred}}) {
			err = ErrOwnersLimit
			return
		}
		did, e := s.token(r, 16, func(id string) bool { return s.usedIDs[id] })
		if e != nil {
			err = e
			return
		}
		item, e = r.config.Sessions.Create(did)
		if e != nil {
			err = errors.New("device: session")
			return
		}
		// PBb F7: the first device of a registry with no devices at all (a
		// fresh hub, or after Reset) is a root, so Approve has a chain to start
		// from. No other enrolment, and no pairing, makes one.
		d := &Device{ID: did, Label: label, Created: r.config.Now(), Passkeys: []webauthn.Credential{cred}, Root: len(s.devices) == 0}
		s.devices[did] = d
		s.usedIDs[did] = true
		device = cloneDevice(d)
		return
	})
	return
}
func (s *registryState) hasCredential(id []byte) bool {
	for _, d := range s.devices {
		for _, c := range d.Passkeys {
			if bytes.Equal(c.ID, id) {
				return true
			}
		}
	}
	return false
}
func (r *Registry) StepUp(id string, ch, credentialID, cd, ad, sig []byte) (session.Session, error) {
	return r.StepUpPass(id, "", ch, credentialID, cd, ad, sig)
}

// StepUpPass is StepUp with an optional pass (PB item 1, signin.go).
func (r *Registry) StepUpPass(id, pass string, ch, credentialID, cd, ad, sig []byte) (next session.Session, err error) {
	did := ""
	defer func() { r.recordStep(id, did, err) }()
	r.with(func(s *registryState) {
		defer s.persist(r)
		if err = s.prepare(r); err != nil {
			return
		}
		if e := s.take(r, Binding{SessionID: id}, Assert, ch); e != nil {
			err = e
			return
		}
		d, _, e := s.deviceSession(r, id)
		if e != nil {
			err = e
			return
		}
		did = d.ID
		signed, e := r.passChallenge(pass, ch)
		if e != nil {
			err = e
			return
		}
		for i, c := range d.Passkeys {
			if !bytes.Equal(c.ID, credentialID) {
				continue
			}
			result, e := r.verifier.VerifyAssertion(signed, c, credentialID, cd, ad, sig)
			if e != nil {
				err = e
				return
			}
			// A verified count is retained even if session rotation cannot obtain entropy.
			d.Passkeys[i].SignCount = result.SignCount
			d.Passkeys[i].BackedUp = result.BackedUp
			next, e = r.config.Sessions.Rotate(id, session.StepUpRotation)
			if e != nil {
				err = errors.New("device: session")
				return
			}
			return
		}
		err = errors.New("device: credential")
		if !s.liveCredential(credentialID) {
			err = notPaired("device: credential")
		}
		return
	})
	return
}
func fresh(now time.Time, item session.Session, within time.Duration) bool {
	age := now.Sub(item.StepUp)
	return within > 0 && !item.StepUp.IsZero() && age >= 0 && age <= within
}
func (r *Registry) StepUpFresh(id string, within time.Duration) (ok bool) {
	r.with(func(s *registryState) {
		if s.prepare(r) != nil {
			return
		}
		_, item, e := s.deviceSession(r, id)
		if e != nil {
			return
		}
		ok = fresh(r.config.Now(), item, within)
		return
	})
	return
}
func (r *Registry) AddPasskey(id string, ch, cd, ao []byte) (err error) {
	did := ""
	defer func() {
		if err == nil {
			r.record(audit.PasskeyAdded, id, did, audit.NoReason)
		}
	}()
	r.with(func(s *registryState) {
		defer s.persist(r)
		if err = s.prepare(r); err != nil {
			return
		}
		if e := s.take(r, Binding{SessionID: id}, Register, ch); e != nil {
			err = e
			return
		}
		d, item, e := s.deviceSession(r, id)
		if e != nil {
			err = e
			return
		}
		if !fresh(r.config.Now(), item, 5*time.Minute) {
			err = errors.New("device: stale step-up")
			return
		}
		if len(d.Passkeys) >= 4 {
			err = errors.New("device: passkey limit")
			return
		}
		cred, e := r.verifier.VerifyRegistration(ch, cd, ao)
		if e != nil {
			err = e
			return
		}
		if s.hasCredential(cred.ID) {
			err = errors.New("device: duplicate credential")
			return
		}
		tentative := cloneDevice(d)
		tentative.Passkeys = append(tentative.Passkeys, cred)
		if !s.ownersFit(d.ID, &tentative) {
			err = ErrOwnersLimit
			return
		}
		d.Passkeys = append(d.Passkeys, cred)
		did = d.ID
		return
	})
	return
}
func (r *Registry) Revoke(actor, target string) (err error) {
	kind := audit.DeviceRevokedOther
	defer func() { r.recordSaved(kind, actor, target, err) }()
	r.with(func(s *registryState) {
		defer s.report(r, &err)
		if err = s.prepare(r); err != nil {
			return
		}
		acting, item, e := s.deviceSession(r, actor)
		if e != nil {
			err = e
			return
		}
		d := s.devices[target]
		if d == nil || d.Revoked {
			err = errors.New("device: revoked")
			return
		}
		if acting.ID != target && !fresh(r.config.Now(), item, 2*time.Minute) {
			err = errors.New("device: stale step-up")
			return
		}
		if acting.ID == target {
			kind = audit.DeviceRevokedSelf
		}
		d.Revoked = true
		for id, p := range s.challenges {
			if p.deviceID == target {
				delete(s.challenges, id)
			}
		}
		s.cancelIssuer(target)
		r.config.Sessions.RevokeDevice(target)
		return
	})
	return
}

// Kill, ClearKill, Revoke and Reset keep their in-memory effect when the save
// fails and return ErrNotSaved (DS1): a restart would undo them.
func (r *Registry) Kill() (err error) {
	r.with(func(s *registryState) {
		defer func() { err = s.persist(r) }()
		s.killed = true
		clear(s.grants)
		clear(s.challenges)
		s.clearPairing()
	})
	r.config.Sessions.Kill()
	r.recordKillNotSaved(err)
	return
}
func (r *Registry) ClearKill() (err error) {
	r.config.Sessions.ClearKill()
	r.with(func(s *registryState) { defer func() { err = s.persist(r) }(); s.killed = false })
	r.recordKillNotSaved(err)
	return
}

// report sets *err to the save's result unless the borrow already failed.
func (s *registryState) report(r *Registry, err *error) {
	if e := s.persist(r); *err == nil {
		*err = e
	}
}

// recordSaved writes a restrictive change's event when it took effect: with
// no reason when saved, with not_saved when the save failed.
func (r *Registry) recordSaved(kind audit.Kind, sid, did string, err error) {
	switch {
	case err == nil:
		r.record(kind, sid, did, audit.NoReason)
	case errors.Is(err, ErrNotSaved):
		r.record(kind, sid, did, audit.NotSaved)
	}
}

// recordKillNotSaved adds one kill_switch event with not_saved after the
// session table's own event, when the kill switch's change was not saved.
func (r *Registry) recordKillNotSaved(err error) {
	if errors.Is(err, ErrNotSaved) && r.config.Audit != nil {
		_ = r.config.Audit.Record(audit.KillSwitch, "", "", audit.KillRoute, audit.NotSaved)
	}
}
func (r *Registry) Reset() (err error) {
	defer func() { r.recordSaved(audit.RegistryReset, "", "", err) }()
	r.with(func(s *registryState) {
		defer s.report(r, &err)
		if err = s.prepare(r); err != nil {
			return
		}
		for id := range s.devices {
			r.config.Sessions.RevokeDevice(id)
		}
		clear(s.devices)
		clear(s.grants)
		clear(s.challenges)
		s.clearPairing()
		return
	})
	return
}
func devicePublic(raw []byte) (*ecdsa.PublicKey, error) {
	if len(raw) != 65 {
		return nil, errors.New("device: key")
	}
	x, y := elliptic.Unmarshal(elliptic.P256(), raw)
	if x == nil {
		return nil, errors.New("device: key")
	}
	return &ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, nil
}
func (r *Registry) keyProof(c string, ch, raw, sig []byte) (*ecdsa.PublicKey, error) {
	return keyMessageProof([]byte("lab-term-devicekey-v1\n"+c+"\n"+r.config.WebAuthn.Origin+"\n"+base64.RawURLEncoding.EncodeToString(ch)), raw, sig)
}

// unlockKeyProof is a device key's unlock (PBc): without a pass, the v1
// assert of the issued challenge (signed is that challenge); with one, the
// version 2 unlock message over signed = SHA-256(pass).
func (r *Registry) unlockKeyProof(pass string, signed, raw, sig []byte) (*ecdsa.PublicKey, error) {
	if pass == "" {
		return r.keyProof("assert", signed, raw, sig)
	}
	return keyMessageProof(agentproto.DeviceKeyMessageV2(agentproto.PurposeUnlock, r.config.WebAuthn.Origin, signed), raw, sig)
}

// keyMessageProof checks sig, by the P-256 point raw, over message.
func keyMessageProof(message, raw, sig []byte) (*ecdsa.PublicKey, error) {
	pub, e := devicePublic(raw)
	if e != nil {
		return nil, e
	}
	h := sha256.Sum256(message)
	if !ecdsa.VerifyASN1(pub, h[:], sig) {
		return nil, errors.New("device: signature")
	}
	return pub, nil
}
func (r *Registry) AddDeviceKey(id string, ch, pub, sig []byte) (err error) {
	did := ""
	defer func() {
		if err == nil {
			r.record(audit.DeviceKeyAdded, id, did, audit.NoReason)
		}
	}()
	r.with(func(s *registryState) {
		defer s.persist(r)
		if err = s.prepare(r); err != nil {
			return
		}
		if e := s.take(r, Binding{SessionID: id}, DeviceKey, ch); e != nil {
			err = e
			return
		}
		d, item, e := s.deviceSession(r, id)
		if e != nil {
			err = e
			return
		}
		if !fresh(r.config.Now(), item, 5*time.Minute) {
			err = errors.New("device: stale step-up")
			return
		}
		if len(d.DeviceKeys) >= 2 {
			err = errors.New("device: key limit")
			return
		}
		k, e := r.keyProof("register", ch, pub, sig)
		if e != nil {
			err = e
			return
		}
		// Keep revoked devices in this search: their keys are tombstones, just
		// like passkey credential IDs, and cannot be moved to another device.
		for _, owner := range s.devices {
			for _, old := range owner.DeviceKeys {
				if old.Equal(k) {
					err = errors.New("device: duplicate key")
					return
				}
			}
		}
		tentative := cloneDevice(d)
		tentative.DeviceKeys = append(tentative.DeviceKeys, k)
		if !s.ownersFit(d.ID, &tentative) {
			err = ErrOwnersLimit
			return
		}
		d.DeviceKeys = append(d.DeviceKeys, k)
		did = d.ID
		return
	})
	return
}
func (r *Registry) DeviceKeyStepUp(id string, ch, pub, sig []byte) (session.Session, error) {
	return r.DeviceKeyStepUpPass(id, "", ch, pub, sig)
}

// DeviceKeyStepUpPass is DeviceKeyStepUp with an optional pass (PB item 1, signin.go).
func (r *Registry) DeviceKeyStepUpPass(id, pass string, ch, pub, sig []byte) (next session.Session, err error) {
	did := ""
	defer func() { r.recordStep(id, did, err) }()
	r.with(func(s *registryState) {
		if err = s.prepare(r); err != nil {
			return
		}
		if e := s.take(r, Binding{SessionID: id}, DeviceKey, ch); e != nil {
			err = e
			return
		}
		d, _, e := s.deviceSession(r, id)
		if e != nil {
			err = e
			return
		}
		did = d.ID
		signed, e := r.passChallenge(pass, ch)
		if e != nil {
			err = e
			return
		}
		k, e := r.unlockKeyProof(pass, signed, pub, sig)
		if e != nil {
			err = e
			return
		}
		found := false
		for _, old := range d.DeviceKeys {
			if old.Equal(k) {
				found = true
				break
			}
		}
		if !found {
			err = errors.New("device: key")
			if !s.liveKey(k) {
				err = notPaired("device: key")
			}
			return
		}
		next, e = r.config.Sessions.Rotate(id, session.StepUpRotation)
		if e != nil {
			err = errors.New("device: session")
			return
		}
		return
	})
	return
}
func cloneDevice(d *Device) Device {
	out := *d
	out.Passkeys = append([]webauthn.Credential(nil), d.Passkeys...)
	for i := range out.Passkeys {
		c := &out.Passkeys[i]
		c.ID = bytes.Clone(c.ID)
		c.PublicKey = cloneKey(c.PublicKey)
	}
	out.Endorsements = append([]agentproto.Endorsement(nil), d.Endorsements...)
	out.DeviceKeys = make([]*ecdsa.PublicKey, len(d.DeviceKeys))
	for i, k := range d.DeviceKeys {
		out.DeviceKeys[i] = cloneKey(k)
	}
	return out
}
func cloneKey(k *ecdsa.PublicKey) *ecdsa.PublicKey {
	return &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).Set(k.X), Y: new(big.Int).Set(k.Y)}
}
