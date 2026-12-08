package device

import (
	"crypto/elliptic"
	"testing"
	"time"
)

// Pass W7: a paired device signs in again with its own credential, no code.
// The challenge belongs to no session and no grant, is single-use, short-lived
// and capped; the device is found by its key or passkey; the new session is
// stepped up because the owner has just touched Touch ID.

func TestSignInWithDeviceKey(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	k := key(8)
	pub := elliptic.Marshal(k.Curve, k.X, k.Y)
	ch, e := f.r.SignInChallenge(DeviceKey)
	if e != nil {
		t.Fatal(e)
	}
	got, next, e := f.r.SignInWithKey(ch, pub, sign(k, keyMessage("assert", ch)))
	if e != nil {
		t.Fatal(e)
	}
	if got.ID != d.ID || next.ID == s.ID || next.DeviceID != d.ID || !f.r.StepUpFresh(next.ID, 5*time.Minute) {
		t.Fatal("sign-in did not open a stepped-up session for the device")
	}
	if _, _, e := f.r.SignInWithKey(ch, pub, sign(k, keyMessage("assert", ch))); e == nil {
		t.Fatal("sign-in challenge used twice")
	}
}

func TestSignInWithPasskey(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	step(t, f, s, 1, 1)
	ch, e := f.r.SignInChallenge(Assert)
	if e != nil {
		t.Fatal(e)
	}
	id, cd, ad, sig := assertion(1, ch, 2)
	got, next, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	if got.ID != d.ID || next.DeviceID != d.ID || !f.r.StepUpFresh(next.ID, 5*time.Minute) {
		t.Fatal("passkey sign-in did not open a stepped-up session")
	}
	// A replayed sign count is refused like any other assertion.
	ch, _ = f.r.SignInChallenge(Assert)
	id, cd, ad, sig = assertion(1, ch, 2)
	if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
		t.Fatal("stale sign count accepted")
	}
}

func TestSignInRefusals(t *testing.T) {
	setupKey := func(t *testing.T) (*fixture, Device, []byte) {
		f := setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		addKey(t, f, s.ID, 8)
		k := key(8)
		return f, d, elliptic.Marshal(k.Curve, k.X, k.Y)
	}
	t.Run("unknown key", func(t *testing.T) {
		f, _, _ := setupKey(t)
		other := key(9)
		ch, _ := f.r.SignInChallenge(DeviceKey)
		if _, _, e := f.r.SignInWithKey(ch, elliptic.Marshal(other.Curve, other.X, other.Y), sign(other, keyMessage("assert", ch))); e == nil {
			t.Fatal("unknown key signed in")
		}
	})
	t.Run("register proof", func(t *testing.T) {
		f, _, pub := setupKey(t)
		ch, _ := f.r.SignInChallenge(DeviceKey)
		if _, _, e := f.r.SignInWithKey(ch, pub, sign(key(8), keyMessage("register", ch))); e == nil {
			t.Fatal("register proof signed in")
		}
	})
	t.Run("session challenge cannot sign in", func(t *testing.T) {
		f := setup(t)
		_, s := enroll(t, f, 1)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		id, cd, ad, sig := assertion(1, ch, 5)
		if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
			t.Fatal("session-bound challenge signed in")
		}
	})
	t.Run("key challenge cannot carry a passkey", func(t *testing.T) {
		f := setup(t)
		enroll(t, f, 1)
		ch, _ := f.r.SignInChallenge(DeviceKey)
		id, cd, ad, sig := assertion(1, ch, 5)
		if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
			t.Fatal("device-key challenge accepted a passkey")
		}
	})
	t.Run("sign-in challenge cannot step up or pair", func(t *testing.T) {
		f, _, pub := setupKey(t)
		_, s := enroll(t, f, 2)
		ch, _ := f.r.SignInChallenge(DeviceKey)
		if _, e := f.r.DeviceKeyStepUp(s.ID, ch, pub, sign(key(8), keyMessage("assert", ch))); e == nil {
			t.Fatal("sign-in challenge stepped up a session")
		}
	})
	t.Run("revoked device", func(t *testing.T) {
		f, d, pub := setupKey(t)
		_, other := enroll(t, f, 2)
		other = step(t, f, other, 2, 1)
		if e := f.r.Revoke(other.ID, d.ID); e != nil {
			t.Fatal(e)
		}
		ch, _ := f.r.SignInChallenge(DeviceKey)
		if _, _, e := f.r.SignInWithKey(ch, pub, sign(key(8), keyMessage("assert", ch))); e == nil {
			t.Fatal("revoked device signed in")
		}
	})
	t.Run("register ceremony", func(t *testing.T) {
		f := setup(t)
		if _, e := f.r.SignInChallenge(Register); e == nil {
			t.Fatal("sign-in challenge for registration")
		}
	})
	t.Run("killed", func(t *testing.T) {
		f, _, _ := setupKey(t)
		f.r.Kill()
		if _, e := f.r.SignInChallenge(DeviceKey); e == nil {
			t.Fatal("sign-in while killed")
		}
	})
	t.Run("cap and expiry", func(t *testing.T) {
		f := setup(t)
		for i := 0; i < 16; i++ {
			if _, e := f.r.SignInChallenge(DeviceKey); e != nil {
				t.Fatal(i, e)
			}
		}
		if _, e := f.r.SignInChallenge(Assert); e == nil {
			t.Fatal("sign-in challenges are not capped")
		}
		f.clock.Advance(2*time.Minute + time.Second)
		if _, e := f.r.SignInChallenge(Assert); e != nil {
			t.Fatal("expired sign-in challenges still count", e)
		}
	})
}

// Review 142 F3: Challenge never makes a sign-in challenge or a mixed binding.
func TestChallengeRefusesSignInBindings(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	for _, b := range []Binding{{SignIn: true}, {SessionID: s.ID, SignIn: true}} {
		if _, e := f.r.Challenge(b, Assert); e == nil {
			t.Fatalf("Challenge accepted %+v", b)
		}
	}
}
