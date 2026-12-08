package device

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/webauthn"
)

func TestConfigurationAndDefaults(t *testing.T) {
	f := setup(t)
	for _, c := range []Config{{WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}}, {Sessions: f.sessions, WebAuthn: webauthn.Config{RPID: "Alpha.invalid", Origin: origin}}, {Sessions: f.sessions, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: "http://alpha.invalid"}}} {
		if _, e := New(c); e == nil {
			t.Fatal("invalid registry config")
		}
	}
	r, e := New(Config{Sessions: f.sessions, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}})
	if e != nil {
		t.Fatal(e)
	}
	if r.config.Random != rand.Reader || r.config.Now == nil {
		t.Fatal("secure defaults missing")
	}
	before := time.Now()
	if n := r.config.Now(); n.Before(before) || n.After(time.Now()) {
		t.Fatal("default clock")
	}
}
func TestSessionChallengeCapIsolationAndCleanup(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	_, other := enroll(t, f, 2)
	for _, c := range []Ceremony{Register, Assert, DeviceKey, Assert} {
		challenge(t, f.r, Binding{SessionID: s.ID}, c)
	}
	if _, e := f.r.Challenge(Binding{SessionID: s.ID}, Register); e == nil {
		t.Fatal("cap must span ceremonies")
	}
	challenge(t, f.r, Binding{SessionID: other.ID}, Assert)
	g := f.grant(t)
	challenge(t, f.r, Binding{GrantID: g}, Register)
	f.sessions.Revoke(s.ID)
	if _, e := f.r.Challenge(Binding{SessionID: s.ID}, Assert); e == nil {
		t.Fatal("ended session issued challenge")
	}
	f.r.with(func(st *registryState) {
		for _, ch := range st.challenges {
			if ch.binding.SessionID == s.ID {
				t.Error("ended session challenges retained")
			}
		}
	})
	f.clock.Advance(2 * time.Minute)
	challenge(t, f.r, Binding{SessionID: other.ID}, Assert)
	f.r.with(func(st *registryState) {
		if len(st.challenges) != 1 {
			t.Error("expired challenges retained", len(st.challenges))
		}
	})
}
func TestUnknownSessionDeviceRevokedFlagAndFutureStepUp(t *testing.T) {
	f := setup(t)
	item, e := f.sessions.Create("missing-device")
	if e != nil {
		t.Fatal(e)
	}
	if _, e := f.r.Challenge(Binding{SessionID: item.ID}, Assert); e == nil {
		t.Fatal("unregistered device")
	}
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	f.clock.Advance(-time.Nanosecond)
	if f.r.StepUpFresh(s.ID, time.Minute) {
		t.Fatal("future step-up accepted")
	}
	f.clock.Advance(time.Nanosecond)
	f.r.with(func(st *registryState) { st.devices[d.ID].Revoked = true })
	if _, e := f.r.Challenge(Binding{SessionID: s.ID}, Assert); e == nil {
		t.Fatal("revoked flag ignored")
	}
}
func TestRevokeUnknownEndedOrAlreadyRevoked(t *testing.T) {
	for _, mode := range []string{"actor", "target", "already"} {
		f := setup(t)
		d, s := enroll(t, f, 1)
		target := d.ID
		if mode == "actor" {
			f.sessions.Revoke(s.ID)
		}
		if mode == "target" {
			target = "unknown"
		}
		if mode == "already" {
			if e := f.r.Revoke(s.ID, d.ID); e != nil {
				t.Fatal(e)
			}
			s, e := f.sessions.Create(d.ID)
			if e != nil {
				t.Fatal(e)
			}
			if e = f.r.Revoke(s.ID, d.ID); e == nil {
				t.Fatal("revoked actor")
			}
			continue
		}
		if e := f.r.Revoke(s.ID, target); e == nil {
			t.Fatal("unavailable revocation accepted")
		}
	}
}
func TestGrantAndChallengeSweepsAndBurnOnFailure(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	f.clock.Advance(10 * time.Minute)
	cd, ao := registration(1, ch)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e == nil {
		t.Fatal("expired grant completed")
	}
	f.r.with(func(st *registryState) {
		if len(st.grants) != 0 || len(st.challenges) != 0 {
			t.Error("expired grant state retained")
		}
	})
	g = f.grant(t)
	ch = challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao = registration(1, ch)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, nil, ao); e == nil {
		t.Fatal("bad ceremony accepted")
	}
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("failed enrollment did not burn grant")
	}
}
func TestChallengeWrongBindingIsBurned(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	_, other := enroll(t, f, 2)
	s = step(t, f, s, 1, 1)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
	cd, ao := registration(3, ch)
	if e := f.r.AddPasskey(other.ID, ch, cd, ao); e == nil {
		t.Fatal("wrong binding accepted")
	}
	if e := f.r.AddPasskey(s.ID, ch, cd, ao); e == nil {
		t.Fatal("wrong binding did not burn challenge")
	}
}
func TestEntropyFailuresAndCollisionsFailClosed(t *testing.T) {
	for _, operation := range []string{"grant", "challenge", "device"} {
		for _, mode := range []string{"error", "collision"} {
			t.Run(operation+"/"+mode, func(t *testing.T) {
				f := setup(t)
				var call func() error
				var repeated []byte
				switch operation {
				case "grant":
					g := f.grant(t)
					raw, e := base64.RawURLEncoding.DecodeString(g)
					if e != nil {
						t.Fatal(e)
					}
					repeated = raw
					code, e := f.sessions.NewBootstrap()
					if e != nil {
						t.Fatal(e)
					}
					call = func() error { _, e := f.r.BeginEnrollment(code); return e }
				case "challenge":
					g := f.grant(t)
					repeated = challenge(t, f.r, Binding{GrantID: g}, Register)
					call = func() error { _, e := f.r.Challenge(Binding{GrantID: g}, Register); return e }
				case "device":
					d, _ := enroll(t, f, 1)
					if e := f.r.Reset(); e != nil {
						t.Fatal(e)
					}
					raw, e := base64.RawURLEncoding.DecodeString(d.ID)
					if e != nil {
						t.Fatal(e)
					}
					repeated = raw
					g := f.grant(t)
					ch := challenge(t, f.r, Binding{GrantID: g}, Register)
					cd, ao := registration(2, ch)
					call = func() error { _, _, e := f.r.FinishEnrollment(g, "lane-2", ch, cd, ao); return e }
				}
				if mode == "error" {
					f.r.config.Random = bytes.NewReader(nil)
				} else {
					f.r.config.Random = bytes.NewReader(bytes.Repeat(repeated, 8))
				}
				if e := call(); e == nil {
					t.Fatal("entropy failure or repeated token accepted")
				}
			})
		}
	}
}
func TestChallengeCanExpireBetweenSweepAndTake(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	start := f.clock.Now()
	calls := 0
	f.r.config.Now = func() time.Time {
		calls++
		if calls == 1 {
			return start
		}
		return start.Add(2 * time.Minute)
	}
	if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
		t.Fatal("challenge expired after sweep still accepted")
	}
}
func TestSessionTableFailureDoesNotCommitDevice(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(1, ch)
	f.sessions.Kill()
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e == nil {
		t.Fatal("failed session creation accepted")
	}
	f.r.with(func(st *registryState) {
		if len(st.devices) != 0 {
			t.Error("device committed after session failure")
		}
	})
}
