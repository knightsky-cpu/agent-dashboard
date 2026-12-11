package device

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

type pairingCode struct {
	issuer  string
	expires time.Time
}

// Sample a uniform 20-bit integer and reject the unused tail. Masking discards
// four independent random bits; no reduction modulo a million biases the code.
// Bound retries so a broken injected entropy source cannot hold the lock forever.
func pairingDigits(random io.Reader) (string, error) {
	for range 128 {
		var b [3]byte
		if _, err := io.ReadFull(random, b[:]); err != nil {
			return "", errors.New("device: entropy")
		}
		n := int(b[0]&15)<<16 | int(b[1])<<8 | int(b[2])
		if n < 1000000 {
			return fmt.Sprintf("%06d", n), nil
		}
	}
	return "", errors.New("device: entropy collision")
}
func (r *Registry) MintPairingCode(id string) (value string, err error) {
	issuer := ""
	defer func() {
		if err == nil {
			r.record(audit.PairingCodeMinted, id, issuer, audit.NoReason)
		}
	}()
	r.with(func(s *registryState) {
		if err = s.prepare(r); err != nil {
			return
		}
		if r.config.Now().Before(s.lockedUntil) {
			err = errors.New("device: pairing refused")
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
		count := 0
		for _, code := range s.codes {
			if code.issuer == d.ID {
				count++
			}
		}
		if count >= 2 {
			err = errors.New("device: pairing limit")
			return
		}
		for range 8 {
			code, e := pairingDigits(r.config.Random)
			if e != nil {
				err = e
				return
			}
			if _, exists := s.codes[code]; exists {
				continue
			}
			s.codes[code] = pairingCode{issuer: d.ID, expires: r.config.Now().Add(2 * time.Minute)}
			issuer = d.ID
			value = code
			return
		}
		err = errors.New("device: entropy collision")
	})
	return
}

var errPairing = errors.New("device: pairing refused")

func (r *Registry) RedeemPairingCode(typed string) (string, error) {
	return r.RedeemPairingCodeFrom(typed, "")
}

// RedeemPairingCodeFrom serves a request from source: a failed redemption is
// unauthenticated and audited within the source's budget (gateway-2); a
// redemption and a lockout are always written.
func (r *Registry) RedeemPairingCodeFrom(typed, source string) (value string, err error) {
	issuer := ""
	reason := audit.DeviceRefused
	locked := false
	defer func() {
		if err != nil {
			r.recordFrom(source, audit.PairingRedemptionFailed, "", issuer, reason)
		} else {
			r.record(audit.PairingCodeRedeemed, "", issuer, reason)
		}
		if locked {
			r.record(audit.PairingLockout, "", "", audit.PairingLocked)
		}
	}()
	r.with(func(s *registryState) {
		if e := s.prepare(r); e != nil {
			reason = auditReason(e)
			err = errPairing
			return
		}
		now := r.config.Now()
		if now.Before(s.lockedUntil) {
			reason = audit.PairingLocked
			err = errPairing
			return
		}
		if !s.lockedUntil.IsZero() {
			s.lockedUntil = time.Time{}
			s.failures = 0
		}
		// Every outstanding code gets one fixed-width constant-time comparison,
		// even for malformed input. Only the final result is inspected after the scan.
		var candidate [6]byte
		copy(candidate[:], typed)
		shape := 0
		if len(typed) == 6 {
			shape = 1
		}
		matched := ""
		for code := range s.codes {
			equal := subtle.ConstantTimeCompare(candidate[:], []byte(code))
			if equal&shape == 1 {
				matched = code
			}
		}
		code, ok := s.codes[matched]
		issuingDevice := s.devices[code.issuer]
		if !ok || !now.Before(code.expires) || issuingDevice == nil || issuingDevice.Revoked {
			s.failures++
			reason = audit.PairingFailure1 + audit.Reason(s.failures-1)
			if s.failures >= 5 {
				clear(s.codes)
				s.lockedUntil = now.Add(2 * time.Minute)
				locked = true
			}
			err = errPairing
			return
		}
		delete(s.codes, matched)
		token, e := s.token(r, 32, func(id string) bool { _, ok := s.grants[sha256.Sum256([]byte(id))]; return ok })
		if e != nil {
			reason = auditReason(e)
			err = errPairing
			return
		}
		s.grants[sha256.Sum256([]byte(token))] = grant{expires: r.config.Now().Add(10 * time.Minute), issuer: code.issuer}
		s.failures = 0
		issuer = code.issuer
		reason = audit.NoReason
		value = token
	})
	return
}
func (s *registryState) clearPairing() {
	clear(s.codes)
	s.failures = 0
	s.lockedUntil = time.Time{}
}
func (s *registryState) cancelIssuer(issuer string) {
	for code, p := range s.codes {
		if p.issuer == issuer {
			delete(s.codes, code)
		}
	}
	for id, g := range s.grants {
		if g.issuer == issuer {
			delete(s.grants, id)
		}
	}
	for id, p := range s.challenges {
		if p.binding.GrantID != "" {
			if _, ok := s.grants[sha256.Sum256([]byte(p.binding.GrantID))]; !ok {
				delete(s.challenges, id)
			}
		}
	}
}

func (s *registryState) validGrant(r *Registry, id string) (grant, bool) {
	g, ok := s.grants[sha256.Sum256([]byte(id))]
	if !ok || !r.config.Now().Before(g.expires) {
		return grant{}, false
	}
	if g.issuer != "" {
		d := s.devices[g.issuer]
		if d == nil || d.Revoked {
			return grant{}, false
		}
	}
	return g, true
}

// FinishPairing registers a passkey using an issuer-bound pairing grant.
// An empty label defaults to Paired device. Bootstrap grants are not accepted.
func (r *Registry) FinishPairing(g, label string, ch, cd, ao []byte) (Device, session.Session, error) {
	return r.finishPairing(g, label, Register, ch, cd, ao)
}

// FinishPairingKey registers a device key with a v1 register proof instead.
func (r *Registry) FinishPairingKey(g, label string, ch, pub, sig []byte) (Device, session.Session, error) {
	return r.finishPairing(g, label, DeviceKey, ch, pub, sig)
}
func (r *Registry) finishPairing(g, label string, c Ceremony, ch, a, b []byte) (device Device, item session.Session, err error) {
	// The device tag on this event identifies the issuer; the session tag
	// identifies the newly paired session. Neither raw identifier is logged.
	defer func() {
		if err == nil {
			r.record(audit.DevicePaired, item.ID, device.IssuerID, audit.NoReason)
		}
	}()
	r.with(func(s *registryState) {
		defer s.persist(r)
		if err = s.prepare(r); err != nil {
			return
		}
		gr, ok := s.validGrant(r, g)
		if !ok || gr.issuer == "" {
			err = errors.New("device: grant")
			return
		}
		// As with enrollment, an authorized attempt burns the grant and all of its
		// challenges, including when verification fails. Unknown grants burn nothing.
		delete(s.grants, sha256.Sum256([]byte(g)))
		e := s.take(r, Binding{GrantID: g}, c, ch)
		for id, p := range s.challenges {
			if p.binding.GrantID == g {
				delete(s.challenges, id)
			}
		}
		if e != nil {
			err = e
			return
		}
		if label == "" {
			label = "Paired device"
		}
		if !validLabel(label) {
			err = errors.New("device: label")
			return
		}
		d := &Device{Label: label, Created: r.config.Now(), IssuerID: gr.issuer}
		if c == Register {
			credential, e := r.verifier.VerifyRegistration(ch, a, b)
			if e != nil {
				err = e
				return
			}
			if s.hasCredential(credential.ID) {
				err = errors.New("device: duplicate credential")
				return
			}
			d.Passkeys = []webauthn.Credential{credential}
		} else {
			pub, e := r.keyProof("register", ch, a, b)
			if e != nil {
				err = e
				return
			}
			for _, owner := range s.devices {
				for _, old := range owner.DeviceKeys {
					if old.Equal(pub) {
						err = errors.New("device: duplicate key")
						return
					}
				}
			}
			d.DeviceKeys = []*ecdsa.PublicKey{pub}
		}
		if !s.ownersFit("", d) {
			err = ErrOwnersLimit
			return
		}
		d.ID, e = s.token(r, 16, func(id string) bool { return s.usedIDs[id] })
		if e != nil {
			err = e
			return
		}
		created, e := r.config.Sessions.Create(d.ID)
		if e != nil {
			err = errors.New("device: session")
			return
		}
		s.usedIDs[d.ID] = true
		rotated, e := r.config.Sessions.Rotate(created.ID, session.PairingRotation)
		if e != nil {
			r.config.Sessions.Revoke(created.ID)
			err = errors.New("device: session")
			return
		}
		s.devices[d.ID] = d
		device = cloneDevice(d)
		item = rotated
	})
	return
}
