package device

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

// Pass H5d: review 142 F7 and review 144 M1, the registry's sign-in gaps.

func keyedSignIn(t *testing.T) (*fixture, Device) {
	t.Helper()
	f := setup(t)
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	return f, d
}

func signInKey(t *testing.T, f *fixture, ch []byte) (Device, error) {
	t.Helper()
	k := key(8)
	d, _, e := f.r.SignInWithKey(ch, marshalKey(&k.PublicKey), sign(k, keyMessage("assert", ch)))
	return d, e
}

func TestRevokedDeviceCannotSignInWithItsPasskey(t *testing.T) {
	f := setup(t)
	d, _ := enroll(t, f, 1)
	_, other := enroll(t, f, 2)
	other = step(t, f, other, 2, 1)
	if e := f.r.Revoke(other.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	ch, e := f.r.SignInChallenge(Assert)
	if e != nil {
		t.Fatal(e)
	}
	id, cd, ad, sig := assertion(1, ch, 5)
	if _, next, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil || next.ID != "" {
		t.Fatal("a revoked device signed in with its passkey")
	}
}

// A verified assertion's backup state is kept, as on step-up.
func TestPasskeySignInKeepsTheBackupState(t *testing.T) {
	f := setup(t)
	d, _ := enroll(t, f, 1)
	ch, e := f.r.SignInChallenge(Assert)
	if e != nil {
		t.Fatal(e)
	}
	id, cd, ad, _ := assertion(1, ch, 1)
	ad[32] = 29 // user present, verified, backup eligible, backed up
	h := sha256.Sum256(cd)
	sig := sign(key(1), append(bytes.Clone(ad), h[:]...))
	if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		if !st.devices[d.ID].Passkeys[0].BackedUp {
			t.Error("sign-in dropped the verified backup state")
		}
	})
}

// If the stepped-up rotation fails, the session made a moment before ends too.
func TestSignInRotationFailureLeavesNoSession(t *testing.T) {
	for _, withKey := range []bool{false, true} {
		f, _ := keyedSignIn(t)
		ceremony := Assert
		if withKey {
			ceremony = DeviceKey
		}
		ch, e := f.r.SignInChallenge(ceremony)
		if e != nil {
			t.Fatal(e)
		}
		var ended []string
		f.sessions.OnEnd(func(id string) { ended = append(ended, id) })
		calls := 0
		f.sessionRandom.observe = func() {
			calls++
			if calls == 2 {
				f.sessionRandom.fail = true
			}
		}
		if withKey {
			_, e = signInKey(t, f, ch)
		} else {
			id, cd, ad, sig := assertion(1, ch, 2)
			_, _, e = f.r.SignInWithPasskey(ch, id, cd, ad, sig)
		}
		if e == nil || auditReason(e) != audit.DeviceSession {
			t.Fatal("rotation failure not refused as a session failure", e)
		}
		if len(ended) != 1 || f.sessions.Allowed(ended[0]) {
			t.Fatal("the session made before the failed rotation is still alive")
		}
		if _, ok := f.sessions.Get(ended[0]); ok {
			t.Fatal("the intermediate session is still in the table")
		}
	}
}

// The device handed back is a copy: changing it changes nothing in the registry.
func TestSignInReturnsACopy(t *testing.T) {
	f, d := keyedSignIn(t)
	ch, _ := f.r.SignInChallenge(DeviceKey)
	got, e := signInKey(t, f, ch)
	if e != nil {
		t.Fatal(e)
	}
	got.DeviceKeys[0].X.SetInt64(1)
	got.Passkeys[0].ID[0] ^= 0xff
	got.Passkeys[0].SignCount = 1000
	ch, _ = f.r.SignInChallenge(DeviceKey)
	if _, e := signInKey(t, f, ch); e != nil {
		t.Fatal("changing a returned device changed the registry's key", e)
	}
	ch, _ = f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 2)
	got, _, e = f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal("changing a returned device changed the registry's passkey", e)
	}
	got.Passkeys[0].ID[0] ^= 0xff
	got.Passkeys[0].SignCount = 1000
	if ids := f.r.CredentialIDs(d.ID); len(ids) != 1 || !bytes.Equal(ids[0], bytes.Repeat([]byte{1}, 16)) {
		t.Fatal("changing a returned device changed the registry's credential ID")
	}
	ch, _ = f.r.SignInChallenge(Assert)
	id, cd, ad, sig = assertion(1, ch, 3)
	if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e != nil {
		t.Fatal("changing a returned device changed the registry's sign count", e)
	}
}

type signInEvent struct{ kind, session, device, reason string }

// Sign-in is audited as a step-up: the new session's tag and the device's tag
// on success, the device's tag (once known) and the reason on refusal.
func TestSignInAuditTags(t *testing.T) {
	f, d := keyedSignIn(t)
	var out bytes.Buffer
	seed := bytes.Repeat([]byte{5}, 32)
	l, e := audit.New(&out, f.clock.Now, bytes.NewReader(seed))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = l
	ch, _ := f.r.SignInChallenge(DeviceKey)
	k := key(8)
	_, keyed, e := f.r.SignInWithKey(ch, marshalKey(&k.PublicKey), sign(k, keyMessage("assert", ch)))
	if e != nil {
		t.Fatal(e)
	}
	ch, _ = f.r.SignInChallenge(Assert)
	id, cd, ad, _ := assertion(1, ch, 2)
	if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, []byte{0x30}); e == nil {
		t.Fatal("bad signature signed in")
	}
	ch, _ = f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 2)
	_, passkeyed, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	tags := func(sid, did string) (string, string) {
		var b bytes.Buffer
		tl, _ := audit.New(&b, f.clock.Now, bytes.NewReader(seed))
		_ = tl.Record(audit.SessionCreated, sid, did, audit.RootRoute, audit.NoReason)
		var ev map[string]any
		_ = json.Unmarshal(b.Bytes(), &ev)
		s, _ := ev["session"].(string)
		dv, _ := ev["device"].(string)
		return s, dv
	}
	event := func(kind string, sid, did string, reason audit.Reason) signInEvent {
		s, dv := tags(sid, did)
		r := ""
		if reason != audit.NoReason {
			r = reasonName(t, reason)
		}
		return signInEvent{kind, s, dv, r}
	}
	want := []signInEvent{
		event("step_up_ok", keyed.ID, d.ID, audit.NoReason),
		event("step_up_refused", "", d.ID, audit.WebauthnSignature),
		event("step_up_ok", passkeyed.ID, d.ID, audit.NoReason),
	}
	var got []signInEvent
	for _, line := range bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n")) {
		var ev map[string]any
		if e := json.Unmarshal(line, &ev); e != nil {
			t.Fatal(e)
		}
		kind, _ := ev["kind"].(string)
		if kind != "step_up_ok" && kind != "step_up_refused" {
			continue
		}
		s, _ := ev["session"].(string)
		dv, _ := ev["device"].(string)
		r, _ := ev["reason"].(string)
		got = append(got, signInEvent{kind, s, dv, r})
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("sign-in audit\n got %v\nwant %v", got, want)
	}
}

// While killed, sign-in is refused as killed, before anything else is looked at.
func TestSignInWhileKilledIsRefusedAsKilled(t *testing.T) {
	f, _ := keyedSignIn(t)
	f.r.Kill()
	if _, e := signInKey(t, f, nil); auditReason(e) != audit.Killed {
		t.Fatal("key sign-in while killed", e)
	}
	if _, _, e := f.r.SignInWithPasskey(nil, nil, nil, nil, nil); auditReason(e) != audit.Killed {
		t.Fatal("passkey sign-in while killed", e)
	}
}

// A sign-in challenge lives exactly two minutes.
func TestSignInChallengeLifetime(t *testing.T) {
	for _, age := range []time.Duration{2*time.Minute - time.Nanosecond, 2 * time.Minute} {
		f, _ := keyedSignIn(t)
		ch, e := f.r.SignInChallenge(DeviceKey)
		if e != nil {
			t.Fatal(e)
		}
		f.clock.Advance(age)
		if _, e := signInKey(t, f, ch); (e == nil) != (age < 2*time.Minute) {
			t.Fatalf("sign-in challenge at %v: %v", age, e)
		}
	}
}

// The sign-in cap counts sign-in challenges only, not a session's own.
func TestSignInCapCountsOnlySignInChallenges(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	for range 4 {
		challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	}
	for i := range maxSignIn {
		if _, e := f.r.SignInChallenge(DeviceKey); e != nil {
			t.Fatal("session challenges counted against the sign-in cap", i, e)
		}
	}
}
