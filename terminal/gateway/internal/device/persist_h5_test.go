package device

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// Pass H5d: review 142 F7/F8 and review 144 M2, the registry's persistence and
// state-file gaps.

func currentState(f *fixture) (b []byte) {
	f.r.with(func(st *registryState) { b = encodeState(st.devices, st.usedIDs, st.killed) })
	return
}

// Every operation that changes durable state saves it before it returns, so a
// crash right after any of them loses nothing.
func TestEveryDurableChangeIsSavedAtOnce(t *testing.T) {
	f, sv := savingSetup(t)
	check := func(what string) {
		t.Helper()
		if !bytes.Equal(sv.last, currentState(f)) {
			t.Fatalf("%s was not saved before the call returned", what)
		}
	}
	_, s := enroll(t, f, 1)
	check("an enrolment")
	s = step(t, f, s, 1, 1)
	check("a step-up's sign count")
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
	cd, ao := registration(2, ch)
	if e := f.r.AddPasskey(s.ID, ch, cd, ao); e != nil {
		t.Fatal(e)
	}
	check("an added passkey")
	addKey(t, f, s.ID, 8)
	check("an added device key")
	var paired Device
	for _, dk := range []bool{false, true} {
		g := pairingGrant(t, f, s.ID)
		ch = challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
		seed := byte(3)
		if dk {
			seed = 4
		}
		d, _, e := finishPair(t, f, g, "", ch, seed, dk)
		if e != nil {
			t.Fatal(e)
		}
		paired = d
		check("a paired device")
	}
	ch, _ = f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 2)
	if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e != nil {
		t.Fatal(e)
	}
	check("a passkey sign-in's sign count")
	if e := f.r.Revoke(s.ID, paired.ID); e != nil {
		t.Fatal(e)
	}
	check("a revocation")
	f.r.Kill()
	check("the kill switch")
	f.r.ClearKill()
	check("clearing the kill switch")
	if e := f.r.Reset(); e != nil {
		t.Fatal(e)
	}
	check("a reset")
}

// A failed save is retried by the next borrow that can change durable state,
// even when that borrow changes nothing itself.
func TestFailedSaveIsRetried(t *testing.T) {
	f := setup(t)
	failing := true
	var last []byte
	f.r.config.Save = func(b []byte) error {
		if failing {
			return errors.New("disk full")
		}
		last = bytes.Clone(b)
		return nil
	}
	d, _ := enroll(t, f, 1)
	failing = false
	if e := f.r.Revoke("nobody", d.ID); e == nil {
		t.Fatal("unknown actor revoked")
	}
	if last == nil || !bytes.Equal(last, currentState(f)) {
		t.Fatal("a failed save was never retried")
	}
}

// Everything saved comes back exactly: flags, counts, issuer, created time.
func TestRestoreKeepsEveryField(t *testing.T) {
	created := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	issuer := storedDevice("dev-a", 2, 1, 16, 1)
	issuer.Created = created
	issuer.Passkeys[0].SignCount = 7
	issuer.Passkeys[0].BackupEligible = true
	issuer.Passkeys[1].BackupEligible = true
	issuer.Passkeys[1].BackedUp = true
	paired := storedDevice("dev-b", 0, 2, 16, 20)
	paired.IssuerID = "dev-a"
	paired.Revoked = true
	paired.Created = created.Add(time.Hour)
	devices := map[string]*Device{"dev-a": issuer, "dev-b": paired}
	used := map[string]bool{"dev-a": true, "dev-b": true, "dev-gone": true}
	tbl, _ := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3})
	r, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Saved: encodeState(devices, used, false)})
	if e != nil {
		t.Fatal(e)
	}
	r.with(func(st *registryState) {
		if len(st.usedIDs) != 3 || !st.usedIDs["dev-gone"] || len(st.devices) != 2 {
			t.Fatal("tombstones or devices lost")
		}
		for id, want := range devices {
			got := st.devices[id]
			if got == nil || got.Label != want.Label || got.IssuerID != want.IssuerID || !got.Created.Equal(want.Created) || got.Revoked != want.Revoked {
				t.Fatalf("device %s restored as %+v", id, got)
			}
			if len(got.Passkeys) != len(want.Passkeys) || len(got.DeviceKeys) != len(want.DeviceKeys) {
				t.Fatalf("device %s credentials lost", id)
			}
			for i, c := range want.Passkeys {
				g := got.Passkeys[i]
				if !bytes.Equal(g.ID, c.ID) || !g.PublicKey.Equal(c.PublicKey) || g.SignCount != c.SignCount || g.BackupEligible != c.BackupEligible || g.BackedUp != c.BackedUp {
					t.Fatalf("device %s passkey %d restored as %+v", id, i, g)
				}
			}
			for i, k := range want.DeviceKeys {
				if !got.DeviceKeys[i].Equal(k) {
					t.Fatalf("device %s key %d changed", id, i)
				}
			}
		}
	})
	if info, ok := r.DeviceInfo("dev-b"); !ok || info.PairedBy != "dev-a" {
		t.Fatal("the paired-by link was lost")
	}
}

// Each damaged file is refused whole; the registry never starts on it.
func TestDamagedStateFilesAreRefused(t *testing.T) {
	base := func() savedState {
		a := storedDevice("dev-a", 1, 1, 16, 1)
		b := storedDevice("dev-b", 1, 1, 16, 2)
		var st savedState
		if e := json.Unmarshal(encodeState(map[string]*Device{"dev-a": a, "dev-b": b}, map[string]bool{"dev-a": true, "dev-b": true}, false), &st); e != nil {
			t.Fatal(e)
		}
		return st
	}
	offCurve := append([]byte{4}, make([]byte, 64)...)
	cases := map[string]func(*savedState){
		"device without a tombstone":    func(st *savedState) { st.UsedIDs = []string{"dev-a"} },
		"one device ID twice":           func(st *savedState) { st.Devices[1].ID = st.Devices[0].ID },
		"empty tombstone":               func(st *savedState) { st.UsedIDs = append(st.UsedIDs, "") },
		"tombstone twice":               func(st *savedState) { st.UsedIDs = append(st.UsedIDs, "dev-a") },
		"credential on two devices":     func(st *savedState) { st.Devices[1].Passkeys[0].ID = st.Devices[0].Passkeys[0].ID },
		"device key on two devices":     func(st *savedState) { st.Devices[1].DeviceKeys[0] = st.Devices[0].DeviceKeys[0] },
		"passkey key off the curve":     func(st *savedState) { st.Devices[0].Passkeys[0].PublicKey = offCurve },
		"device key off the curve":      func(st *savedState) { st.Devices[0].DeviceKeys[0] = offCurve },
		"passkey key of the wrong size": func(st *savedState) { st.Devices[0].Passkeys[0].PublicKey = offCurve[:33] },
	}
	ok, _ := json.Marshal(base())
	tbl, _ := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3})
	start := func(b []byte) error {
		_, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Saved: b})
		return e
	}
	if e := start(ok); e != nil {
		t.Fatal("the undamaged file was refused", e)
	}
	for name, damage := range cases {
		st := base()
		damage(&st)
		b, _ := json.Marshal(st)
		if e := start(b); e == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
