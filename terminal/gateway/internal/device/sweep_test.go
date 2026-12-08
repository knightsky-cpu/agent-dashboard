package device

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestEveryASCIILabelCharacter(t *testing.T) {
	const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ._-"
	for c := byte(0); c < 128; c++ {
		t.Run(fmt.Sprintf("byte-%d", c), func(t *testing.T) {
			f := setup(t)
			g := f.grant(t)
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			cd, ao := registration(1, ch)
			_, _, e := f.r.FinishEnrollment(g, string([]byte{c}), ch, cd, ao)
			if (e == nil) != strings.ContainsRune(allowed, rune(c)) {
				t.Fatal("label alphabet boundary", e)
			}
		})
	}
}
func TestUnknownSessionCeremony(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	if _, e := f.r.Challenge(Binding{SessionID: s.ID}, Ceremony("unknown")); e == nil {
		t.Fatal("unknown ceremony")
	}
}
func TestEnrollmentDropsOnlyItsOwnChallenges(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	a := challenge(t, f.r, Binding{GrantID: g}, Register)
	challenge(t, f.r, Binding{GrantID: g}, Register)
	other := f.grant(t)
	b := challenge(t, f.r, Binding{GrantID: other}, Register)
	cd, ao := registration(1, a)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", a, cd, ao); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		if len(st.challenges) != 1 {
			t.Error("used grant retains challenges or discarded other grant")
		}
		if _, ok := st.challenges[sha256.Sum256(b)]; !ok {
			t.Error("other grant's challenge lost")
		}
	})
	cd, ao = registration(2, b)
	if _, _, e := f.r.FinishEnrollment(other, "lane-2", b, cd, ao); e != nil {
		t.Fatal("independent grant affected", e)
	}
}
func TestRevocationDropsOnlyTargetChallenges(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	_, other := enroll(t, f, 2)
	targetCh := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	otherCh := challenge(t, f.r, Binding{SessionID: other.ID}, Assert)
	if e := f.r.Revoke(s.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		if _, ok := st.challenges[sha256.Sum256(targetCh)]; ok {
			t.Error("revoked challenge retained")
		}
		if _, ok := st.challenges[sha256.Sum256(otherCh)]; !ok {
			t.Error("other device challenge discarded")
		}
	})
}
func TestFreshnessRejectsZeroWindowImmediately(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	if f.r.StepUpFresh(s.ID, 0) {
		t.Fatal("zero window permits step-up")
	}
}
func TestRevocationOfMissingOrRevokedTargetByFreshActor(t *testing.T) {
	f := setup(t)
	_, a := enroll(t, f, 1)
	d, b := enroll(t, f, 2)
	a = step(t, f, a, 1, 1)
	if e := f.r.Revoke(a.ID, "missing"); e == nil {
		t.Fatal("missing target")
	}
	if e := f.r.Revoke(b.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	if e := f.r.Revoke(a.ID, d.ID); e == nil {
		t.Fatal("already revoked target accepted")
	}
}
func TestStepUpRotationEntropyFailure(t *testing.T) {
	for _, kind := range []string{"passkey", "devicekey"} {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		addKey(t, f, s.ID, 8)
		if kind == "passkey" {
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
			id, cd, ad, sig := assertion(1, ch, 2)
			f.sessionRandom.fail = true
			if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
				t.Fatal("step-up ignored rotation failure")
			}
		} else {
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
			k := key(8)
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			f.sessionRandom.fail = true
			if _, e := f.r.DeviceKeyStepUp(s.ID, ch, pub, sign(k, keyMessage("assert", ch))); e == nil {
				t.Fatal("device-key step-up ignored rotation failure")
			}
		}
		if !f.sessions.Allowed(s.ID) {
			t.Fatal("entropy failure ended old session")
		}
	}
}
func TestVerifiedBackupFlagPersists(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	id, cd, ad, _ := assertion(1, ch, 1)
	ad[32] = 29
	h := sha256.Sum256(cd)
	sig := sign(key(1), append(bytes.Clone(ad), h[:]...))
	if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		if !st.devices[d.ID].Passkeys[0].BackedUp {
			t.Error("backup flag not saved")
		}
	})
}

// A revoked flag is authoritative even if a trusted caller has made a live
// session for that ID. Force this state while retaining a pending ceremony.
func TestRevokedFlagRefusesExistingCeremonies(t *testing.T) {
	for _, operation := range []string{"step", "key step", "add passkey", "add key", "fresh"} {
		f := setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		addKey(t, f, s.ID, 8)
		c := Assert
		if operation == "add passkey" {
			c = Register
		}
		if operation == "key step" || operation == "add key" {
			c = DeviceKey
		}
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, c)
		f.r.with(func(st *registryState) { st.devices[d.ID].Revoked = true })
		switch operation {
		case "step":
			id, cd, ad, sig := assertion(1, ch, 2)
			if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
				t.Fatal("revoked step-up")
			}
		case "key step":
			k := key(8)
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			if _, e := f.r.DeviceKeyStepUp(s.ID, ch, pub, sign(k, keyMessage("assert", ch))); e == nil {
				t.Fatal("revoked key step-up")
			}
		case "add passkey":
			cd, ao := registration(3, ch)
			if e := f.r.AddPasskey(s.ID, ch, cd, ao); e == nil {
				t.Fatal("revoked passkey addition")
			}
		case "add key":
			k := key(9)
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			if e := f.r.AddDeviceKey(s.ID, ch, pub, sign(k, keyMessage("register", ch))); e == nil {
				t.Fatal("revoked key addition")
			}
		case "fresh":
			if f.r.StepUpFresh(s.ID, 5*time.Minute) {
				t.Fatal("revoked freshness")
			}
		}
	}
}
func TestLateGrantChallengeDiesWithExpiredGrant(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	f.clock.Advance(10*time.Minute - time.Second)
	challenge(t, f.r, Binding{GrantID: g}, Register)
	f.clock.Advance(time.Second)
	_ = f.r.StepUpFresh("missing", time.Minute)
	f.r.with(func(st *registryState) {
		if len(st.grants) != 0 || len(st.challenges) != 0 {
			t.Error("challenge outlived its grant")
		}
	})
}
func TestRefusalReasonsRemainSpecific(t *testing.T) {
	f := setup(t)
	if _, e := f.r.Challenge(Binding{SessionID: "missing"}, Assert); auditReason(e) != audit.DeviceSession {
		t.Fatal("missing session reason", e)
	}
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(1, ch)
	f.clock.Advance(10 * time.Minute)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); auditReason(e) != audit.DeviceGrant {
		t.Fatal("expired grant reason", e)
	}
	f = setup(t)
	g = f.grant(t)
	ch = challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao = registration(1, ch)
	f.r.config.Random = bytes.NewReader(nil)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); auditReason(e) != audit.DeviceEntropy {
		t.Fatal("entropy reason", e)
	}
	for _, kind := range []string{"passkey", "key"} {
		f = setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		c := Register
		if kind == "key" {
			c = DeviceKey
		}
		ch = challenge(t, f.r, Binding{SessionID: s.ID}, c)
		f.r.with(func(st *registryState) { st.devices[d.ID].Revoked = true })
		var e error
		if kind == "passkey" {
			cd, ao = registration(3, ch)
			e = f.r.AddPasskey(s.ID, ch, cd, ao)
		} else {
			k := key(8)
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			e = f.r.AddDeviceKey(s.ID, ch, pub, sign(k, keyMessage("register", ch)))
		}
		if auditReason(e) != audit.Revoked {
			t.Fatal("revoked device reason", e)
		}
	}
}

type shortReader struct{ source *bytes.Reader }

func (s shortReader) Read(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return s.source.Read(p)
}
func TestEntropyShortReadsAreFullyAssembled(t *testing.T) {
	for _, kind := range []string{"grant", "challenge", "device"} {
		f := setup(t)
		raw := make([]byte, 32)
		for i := range raw {
			raw[i] = byte(i + 1)
		}
		switch kind {
		case "grant":
			code, e := f.sessions.NewBootstrap()
			if e != nil {
				t.Fatal(e)
			}
			f.r.config.Random = shortReader{bytes.NewReader(raw)}
			g, e := f.r.BeginEnrollment(code)
			if e != nil {
				t.Fatal(e)
			}
			if g != base64.RawURLEncoding.EncodeToString(raw) {
				t.Fatal("partial grant entropy")
			}
		case "challenge":
			g := f.grant(t)
			f.r.config.Random = shortReader{bytes.NewReader(raw)}
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			if !bytes.Equal(ch, raw) {
				t.Fatal("partial challenge entropy")
			}
		case "device":
			g := f.grant(t)
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			cd, ao := registration(1, ch)
			f.r.config.Random = shortReader{bytes.NewReader(raw[:16])}
			d, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
			if e != nil {
				t.Fatal(e)
			}
			if d.ID != base64.RawURLEncoding.EncodeToString(raw[:16]) {
				t.Fatal("partial device entropy")
			}
		}
	}
}

// These refusals must come from the registry's kill guard, before malformed
// input can select a different reason or consume/sweep any capability.
func registryRefusalCalls() map[string]func(*Registry) error {
	return map[string]func(*Registry) error{
		"bootstrap":   func(r *Registry) error { _, e := r.BeginEnrollment("unknown"); return e },
		"challenge":   func(r *Registry) error { _, e := r.Challenge(Binding{}, Assert); return e },
		"enroll":      func(r *Registry) error { _, _, e := r.FinishEnrollment("unknown", "lane-1", nil, nil, nil); return e },
		"step":        func(r *Registry) error { _, e := r.StepUp("unknown", nil, nil, nil, nil, nil); return e },
		"add passkey": func(r *Registry) error { return r.AddPasskey("unknown", nil, nil, nil) },
		"add key":     func(r *Registry) error { return r.AddDeviceKey("unknown", nil, nil, nil) },
		"key step":    func(r *Registry) error { _, e := r.DeviceKeyStepUp("unknown", nil, nil, nil); return e },
		"revoke":      func(r *Registry) error { return r.Revoke("unknown", "unknown") },
		"reset":       func(r *Registry) error { return r.Reset() },
	}
}

func TestKilledGuardPrecedesEveryOtherRefusal(t *testing.T) {
	for name, call := range registryRefusalCalls() {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			f.r.Kill()
			f.r.config.Now = func() time.Time { t.Error("killed operation reached clock"); return f.clock.Now() }
			if err := call(f.r); auditReason(err) != audit.Killed {
				t.Fatal("operation did not refuse at kill guard", err)
			}
		})
	}
}

func TestEveryOperationSweepsExpiredCapabilities(t *testing.T) {
	calls := registryRefusalCalls()
	calls["fresh"] = func(r *Registry) error { _ = r.StepUpFresh("unknown", time.Minute); return nil }
	for name, call := range calls {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			g := f.grant(t)
			challenge(t, f.r, Binding{GrantID: g}, Register)
			f.clock.Advance(10 * time.Minute)
			_ = call(f.r)
			f.r.with(func(s *registryState) {
				if len(s.grants) != 0 || len(s.challenges) != 0 {
					t.Error("operation did not sweep expired capabilities")
				}
			})
		})
	}
}
