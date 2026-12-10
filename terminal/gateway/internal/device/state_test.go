package device

import (
	"crypto/elliptic"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// Pass W7: paired devices survive a gateway restart. The registry hands its
// durable state (devices, their passkeys and keys, tombstones, the kill switch)
// to a Save hook whenever it changes, and New restores it; sessions are never saved.

type saver struct {
	last  []byte
	count int
}

func (s *saver) save(b []byte) error { s.last = append([]byte(nil), b...); s.count++; return nil }

func restored(t *testing.T, f *fixture, saved []byte) (*Registry, *session.Table) {
	t.Helper()
	tbl, e := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: 10 * time.Minute, BootstrapAttempts: 3, Now: f.clock.Now, AfterFunc: func(time.Duration, func()) session.Timer { return inertTimer{} }, Random: &seededReader{n: 5000}})
	if e != nil {
		t.Fatal(e)
	}
	r, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Now: f.clock.Now, Random: &seededReader{n: 9000}, Saved: saved})
	if e != nil {
		t.Fatal(e)
	}
	return r, tbl
}

func savingSetup(t *testing.T) (*fixture, *saver) {
	f := setup(t)
	s := &saver{}
	f.r.config.Save = s.save
	return f, s
}

func TestDevicesSurviveARestart(t *testing.T) {
	f, s := savingSetup(t)
	d, sess := enroll(t, f, 1)
	sess = step(t, f, sess, 1, 1)
	addKey(t, f, sess.ID, 8)
	if s.last == nil || strings.Contains(string(s.last), sess.ID) {
		t.Fatal("state not saved, or a session was saved")
	}
	r, _ := restored(t, f, s.last)
	got, ok := r.DeviceInfo(d.ID)
	if !ok || got.Label != "lane-1" || got.Passkeys != 1 || got.DeviceKeys != 1 || got.Revoked {
		t.Fatal("restored device", got, ok)
	}
	// The restored key signs in.
	k := key(8)
	ch, e := r.SignInChallenge(DeviceKey)
	if e != nil {
		t.Fatal(e)
	}
	if dev, _, e := r.SignInWithKey(ch, elliptic.Marshal(k.Curve, k.X, k.Y), sign(k, keyMessage("assert", ch))); e != nil || dev.ID != d.ID {
		t.Fatal("restored key cannot sign in", e)
	}
	// The passkey's sign count survives: a replayed count is still refused.
	ch, _ = r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	if _, _, e := r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
		t.Fatal("sign count lost across a restart")
	}
	ch, _ = r.SignInChallenge(Assert)
	id, cd, ad, sig = assertion(1, ch, 2)
	if _, _, e := r.SignInWithPasskey(ch, id, cd, ad, sig); e != nil {
		t.Fatal("restored passkey cannot sign in", e)
	}
}

func TestRevocationAndKillSurviveARestart(t *testing.T) {
	f, s := savingSetup(t)
	d, _ := enroll(t, f, 1)
	_, other := enroll(t, f, 2)
	other = step(t, f, other, 2, 1)
	if e := f.r.Revoke(other.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	f.r.Kill()
	r, tbl := restored(t, f, s.last)
	if info, ok := r.DeviceInfo(d.ID); !ok || !info.Revoked {
		t.Fatal("revocation lost")
	}
	if !r.Counts().Killed {
		t.Fatal("kill switch lost")
	}
	if _, e := tbl.Create(other.DeviceID); e == nil {
		t.Fatal("restored kill did not reach the session table")
	}
}

func TestSaveOnlyWhenDurableStateChanges(t *testing.T) {
	f, s := savingSetup(t)
	_, sess := enroll(t, f, 1)
	n := s.count
	challenge(t, f.r, Binding{SessionID: sess.ID}, Assert)
	f.r.SignInChallenge(DeviceKey)
	f.r.Devices()
	if s.count != n {
		t.Fatal("saved without a durable change")
	}
}

func TestBadSavedStateRefusesToStart(t *testing.T) {
	f, s := savingSetup(t)
	enroll(t, f, 1)
	good := string(s.last)
	for _, bad := range []string{"", "{", `{"version":3,"devices":[]}`, `{"version":2,"devices":[]}`, strings.Replace(good, `"version":2`, `"version":2,"extra":1`, 1),
		strings.Replace(good, `"label":"lane-1"`, `"label":"<bad>"`, 1)} {
		tbl, _ := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3})
		if _, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Saved: []byte(bad)}); e == nil && bad != "" {
			t.Fatalf("accepted bad state %.40q", bad)
		}
	}
}

// Review 142 F1 and F2: an empty or trailing-junk file never half-loads.
func TestDamagedStateNeverHalfLoads(t *testing.T) {
	tbl, _ := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3})
	for _, bad := range []string{"", `{"version":1,"killed":false,"usedIds":[],"devices":[]}}junk`, `{"version":1,"killed":false,"usedIds":[],"devices":[]}]{"killed":true}`, `{"version":1,"killed":false,"usedIds":[],"devices":[]} {}`} {
		if _, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Saved: []byte(bad)}); e == nil {
			t.Fatalf("accepted damaged state %q", bad)
		}
	}
	// No file at all (nil) is a fresh start.
	if _, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}}); e != nil {
		t.Fatal(e)
	}
}

// Review 142 F4: refused or read-only calls on a fresh registry write nothing.
func TestNothingSavedWithoutAChange(t *testing.T) {
	f, s := savingSetup(t)
	f.r.SignInWithKey(nil, nil, nil)
	f.r.SignInWithPasskey(nil, nil, nil, nil, nil)
	f.r.Revoke("nobody", "nothing")
	if s.count != 0 {
		t.Fatal("saved without a durable change", s.count)
	}
}
