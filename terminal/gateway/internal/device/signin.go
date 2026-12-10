package device

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha256"
	"errors"
	"io"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/session"
)

// A paired device signs in again with its own credential and no code (pass W7):
// the Lab Ops app with its Touch ID device key, a browser with its passkey. The
// challenge belongs to no session and no grant; it is single-use, lives two
// minutes and at most maxSignIn are outstanding. The device is found by the key
// or credential, never by anything the client names, and the new session is
// stepped up because the owner has just passed Touch ID.
const maxSignIn = 16

// maxSignInPerSource caps the outstanding sign-in challenges of one peer, so
// that no one peer can fill maxSignIn and lock everyone out (gateway-3).
const maxSignInPerSource = 4

// The ...From methods serve a request from source (gate.Source, never ""):
// its sign-in challenges count against that source's share (gateway-3), and
// its refusals are audited within that source's budget (gateway-2). The plain
// methods are an in-process caller's, source "", held only to the hub-wide
// caps and never limited in the audit log.

func (r *Registry) SignInChallenge(c Ceremony) ([]byte, error) {
	return r.SignInChallengeFrom(c, "")
}

func (r *Registry) SignInChallengeFrom(c Ceremony, source string) (value []byte, err error) {
	r.with(func(s *registryState) {
		if err = s.prepare(r); err != nil {
			return
		}
		if c != Assert && c != DeviceKey {
			err = errors.New("device: ceremony")
			return
		}
		count, mine := 0, 0
		for _, ch := range s.challenges {
			if ch.binding.SignIn {
				count++
				if source != "" && ch.source == source {
					mine++
				}
			}
		}
		if count >= maxSignIn || mine >= maxSignInPerSource {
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
			s.challenges[id] = pending{Binding{SignIn: true}, c, "", r.config.Now().Add(2 * time.Minute), source}
			value = raw
			return
		}
		err = errors.New("device: entropy collision")
	})
	return
}

// SignInWithKey checks the v1 assert proof and finds the live device holding the key.
func (r *Registry) SignInWithKey(ch, pub, sig []byte) (Device, session.Session, error) {
	return r.SignInWithKeyFrom("", ch, pub, sig)
}

func (r *Registry) SignInWithKeyFrom(source string, ch, pub, sig []byte) (Device, session.Session, error) {
	return r.SignInWithKeyPassFrom(source, "", ch, pub, sig)
}

// SignInWithKeyPassFrom is SignInWithKeyFrom with an optional pass (PB item
// 1): with one, the proof is the version 2 unlock message over SHA-256(pass)
// (PBc), whose nonce is ch.
func (r *Registry) SignInWithKeyPassFrom(source, pass string, ch, pub, sig []byte) (device Device, next session.Session, err error) {
	did := ""
	defer func() { r.recordStepFrom(source, next.ID, did, err) }()
	r.with(func(s *registryState) {
		// Nothing durable changes here (a key sign-in has no counter), so no persist.
		if err = s.prepare(r); err != nil {
			return
		}
		if e := s.take(r, Binding{SignIn: true}, DeviceKey, ch); e != nil {
			err = e
			return
		}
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
		for _, d := range s.devices {
			if d.Revoked {
				continue
			}
			for _, old := range d.DeviceKeys {
				if old.Equal(k) {
					did = d.ID
					next, err = s.openStepped(r, d)
					if err == nil {
						device = cloneDevice(d)
					}
					return
				}
			}
		}
		err = notPaired("device: key")
	})
	return
}

// SignInWithPasskey verifies a WebAuthn assertion from the live device owning the credential.
func (r *Registry) SignInWithPasskey(ch, credentialID, cd, ad, sig []byte) (Device, session.Session, error) {
	return r.SignInWithPasskeyFrom("", ch, credentialID, cd, ad, sig)
}

func (r *Registry) SignInWithPasskeyFrom(source string, ch, credentialID, cd, ad, sig []byte) (Device, session.Session, error) {
	return r.SignInWithPasskeyPassFrom(source, "", ch, credentialID, cd, ad, sig)
}

// SignInWithPasskeyPassFrom is SignInWithPasskeyFrom with an optional pass
// (PB item 1): with one, the assertion's challenge is SHA-256(pass).
func (r *Registry) SignInWithPasskeyPassFrom(source, pass string, ch, credentialID, cd, ad, sig []byte) (device Device, next session.Session, err error) {
	did := ""
	defer func() { r.recordStepFrom(source, next.ID, did, err) }()
	r.with(func(s *registryState) {
		defer s.persist(r)
		if err = s.prepare(r); err != nil {
			return
		}
		if e := s.take(r, Binding{SignIn: true}, Assert, ch); e != nil {
			err = e
			return
		}
		signed, e := r.passChallenge(pass, ch)
		if e != nil {
			err = e
			return
		}
		for _, d := range s.devices {
			if d.Revoked {
				continue
			}
			for i, c := range d.Passkeys {
				if !bytes.Equal(c.ID, credentialID) {
					continue
				}
				did = d.ID
				result, e := r.verifier.VerifyAssertion(signed, c, credentialID, cd, ad, sig)
				if e != nil {
					err = e
					return
				}
				d.Passkeys[i].SignCount = result.SignCount
				d.Passkeys[i].BackedUp = result.BackedUp
				next, err = s.openStepped(r, d)
				if err == nil {
					device = cloneDevice(d)
				}
				return
			}
		}
		err = notPaired("device: credential")
	})
	return
}

// ErrNotPaired matches a refusal made because the requesting device's key or
// passkey is held by no live device: removed, reset or never paired (FT2,
// terminal-web-2). Its text stays the registry's usual one, so audit reasons
// do not change.
var ErrNotPaired = errors.New("device: not paired")

type notPaired string

func (e notPaired) Error() string        { return string(e) }
func (e notPaired) Is(target error) bool { return target == ErrNotPaired }

// liveKey reports whether a live device holds k.
func (s *registryState) liveKey(k *ecdsa.PublicKey) bool {
	for _, d := range s.devices {
		if d.Revoked {
			continue
		}
		for _, old := range d.DeviceKeys {
			if old.Equal(k) {
				return true
			}
		}
	}
	return false
}

// liveCredential reports whether a live device holds the passkey id.
func (s *registryState) liveCredential(id []byte) bool {
	for _, d := range s.devices {
		if d.Revoked {
			continue
		}
		for _, c := range d.Passkeys {
			if bytes.Equal(c.ID, id) {
				return true
			}
		}
	}
	return false
}

// openStepped opens a session for the device and steps it up at once.
func (s *registryState) openStepped(r *Registry, d *Device) (session.Session, error) {
	item, e := r.config.Sessions.Create(d.ID)
	if e != nil {
		return session.Session{}, errors.New("device: session")
	}
	next, e := r.config.Sessions.Rotate(item.ID, session.StepUpRotation)
	if e != nil {
		r.config.Sessions.Revoke(item.ID)
		return session.Session{}, errors.New("device: session")
	}
	return next, nil
}

// passChallenge is the challenge an unlock's proof covers (PB item 1):
// without a pass, the issued challenge ch itself, as before; with one,
// C = SHA-256(pass). The pass must be for this hub's origin, expire in the
// future and at most 1 h 2 min ahead (hub clock, PBc), carry a valid P-256
// session key, and name ch, the challenge taken for this ceremony, as its
// nonce. Callers take ch first, so a refused pass still uses it up.
func (r *Registry) passChallenge(pass string, ch []byte) ([]byte, error) {
	if pass == "" {
		return ch, nil
	}
	p, e := agentproto.ParsePass(pass)
	if e != nil || p.Origin != r.config.WebAuthn.Origin || !p.Current(r.config.Now()) || !bytes.Equal(p.Nonce, ch) {
		return nil, errors.New("device: pass")
	}
	c := sha256.Sum256([]byte(pass))
	return c[:], nil
}
