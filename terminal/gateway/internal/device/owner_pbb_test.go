package device

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

// PBb (review 231): F7, a fresh hub's first device is a root; F3 and F4,
// tests for controls the review's mutants showed untested.

// F7: a device enrolled into a registry with no devices at all is a root,
// and so is the first one after a reset. No other enrolment or pairing makes
// one.
func TestPBbFirstEnrolmentIsRoot(t *testing.T) {
	f, writes := pbFrom(t, nil)
	a, as := enroll(t, f, 1)
	as = step(t, f, as, 1, 1)
	if !info(t, f, a.ID).Endorsed {
		t.Fatal("the first device of a fresh hub is not a root")
	}
	// A second enrolment, and a pairing, are not roots.
	b, _ := enroll(t, f, 2)
	if info(t, f, b.ID).Endorsed {
		t.Fatal("a second enrolled device is a root")
	}
	g := pairingGrant(t, f, as.ID)
	p, _, e := finishPair(t, f, g, "lane-2", challenge(t, f.r, Binding{GrantID: g}, DeviceKey), 3, true)
	if e != nil {
		t.Fatal(e)
	}
	if info(t, f, p.ID).Endorsed {
		t.Fatal("a paired device is a root")
	}
	// The root's Approve endorses B (the UI's chain), as on a migrated hub;
	// PBc: with its device key.
	addKey(t, f, as.ID, 8)
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), passkeyOwner(2))); e != nil {
		t.Fatal(e)
	}
	if !info(t, f, b.ID).Endorsed {
		t.Fatal("a device the fresh hub's root endorsed is not endorsed")
	}
	// The root flag is saved, and loads back.
	roots := func(saved []byte) map[string]bool {
		var v struct {
			Devices []struct {
				ID   string `json:"id"`
				Root bool   `json:"root"`
			} `json:"devices"`
		}
		if err := json.Unmarshal(saved, &v); err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for _, d := range v.Devices {
			out[d.ID] = d.Root
		}
		return out
	}
	last := (*writes)[len(*writes)-1]
	if got := roots(last); !got[a.ID] || got[b.ID] || got[p.ID] || len(got) != 3 {
		t.Fatalf("saved roots %v", got)
	}
	g2, _ := pbFrom(t, last)
	if !info(t, g2, a.ID).Endorsed || !info(t, g2, b.ID).Endorsed || info(t, g2, p.ID).Endorsed {
		t.Fatal("roots and chain lost on reload")
	}
	// After a reset, the next enrolment is a root again, and only that one.
	if e := f.r.Reset(); e != nil {
		t.Fatal(e)
	}
	c, _ := enroll(t, f, 4)
	d, _ := enroll(t, f, 5)
	if !info(t, f, c.ID).Endorsed || info(t, f, d.ID).Endorsed {
		t.Fatal("after a reset, the first enrolment must be the only root")
	}
}

// F7: a registry loaded with only revoked devices is not empty: enrolment
// there makes no root.
func TestPBbRevokedDevicesAreNotAnEmptyRegistry(t *testing.T) {
	f, writes := pbFrom(t, nil)
	enroll(t, f, 1)
	// Every device in the saved file revoked.
	var m map[string]any
	if err := json.Unmarshal((*writes)[len(*writes)-1], &m); err != nil {
		t.Fatal(err)
	}
	for _, d := range m["devices"].([]any) {
		d.(map[string]any)["revoked"] = true
	}
	saved, _ := json.Marshal(m)
	g, _ := pbFrom(t, saved)
	if live := g.r.Owners().Keys; len(live) != 0 {
		t.Fatalf("live keys %v", live)
	}
	c, _ := enroll(t, g, 3)
	if info(t, g, c.ID).Endorsed {
		t.Fatal("an enrolment beside other devices became a root")
	}
}

// F3 (mutant M25): a passkey endorsement proof that also carries a publicKey
// is refused, and nothing is stored or counted. PBc: every passkey proof is
// refused now, with or without it (owner_pbc_test.go).
func TestPBbEndorsePasskeyProofWithPublicKey(t *testing.T) {
	f := setup(t)
	_, as := enroll(t, f, 1)
	as = step(t, f, as, 1, 1)
	b, _ := enroll(t, f, 2)
	proof := endorsePasskey(t, 1, passkeyOwner(2), 2)
	proof.PublicKey = base64.RawURLEncoding.EncodeToString(pbPub(key(1)))
	if e := f.r.Endorse(as.ID, b.ID, proof); e == nil {
		t.Fatal("a passkey proof carrying a publicKey endorsed")
	}
	if n := len(f.r.Owners().Endorsements); n != 0 {
		t.Fatalf("%d endorsements stored", n)
	}
	proof.PublicKey = ""
	if e := f.r.Endorse(as.ID, b.ID, proof); !errors.Is(e, ErrApproveInApp) {
		t.Fatal("the proof without a publicKey:", e)
	}
}

// F4 (mutants M32c, M32h, M32i): on every unlock that may carry a pass, a
// refused pass still uses up the issued challenge, as the key sign-in does
// (TestPBSignInWithKeyAndPass).
func TestPBbRefusedPassBurnsChallenge(t *testing.T) {
	// A pass for another origin, around the issued challenge.
	badPass := func(f *fixture, ch []byte) string {
		p, _ := pbPass(t, "https://other.invalid:8843", pbNow(f).Add(time.Hour), ch)
		return p
	}
	t.Run("passkey sign-in", func(t *testing.T) {
		f := setup(t)
		_, s := enroll(t, f, 1)
		step(t, f, s, 1, 1)
		ch, _ := f.r.SignInChallenge(Assert)
		p, c := pbPass(t, origin, pbNow(f).Add(time.Hour), ch)
		id, cd, ad, sig := assertion(1, c, 2)
		if _, _, e := f.r.SignInWithPasskeyPassFrom("", badPass(f, ch), ch, id, cd, ad, sig); e == nil {
			t.Fatal("a pass for another origin signed in")
		}
		if _, _, e := f.r.SignInWithPasskeyPassFrom("", p, ch, id, cd, ad, sig); e == nil {
			t.Fatal("a challenge refused once was used again")
		}
	})
	t.Run("passkey step-up", func(t *testing.T) {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		p, c := pbPass(t, origin, pbNow(f).Add(time.Hour), ch)
		id, cd, ad, sig := assertion(1, c, 2)
		if _, e := f.r.StepUpPass(s.ID, badPass(f, ch), ch, id, cd, ad, sig); e == nil {
			t.Fatal("a pass for another origin stepped up")
		}
		if _, e := f.r.StepUpPass(s.ID, p, ch, id, cd, ad, sig); e == nil {
			t.Fatal("a challenge refused once was used again")
		}
	})
	t.Run("device-key step-up", func(t *testing.T) {
		f := setup(t)
		_, s := pbKeyDevice(t, f, 1, 8)
		k := key(8)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		p, c := pbPass(t, origin, pbNow(f).Add(time.Hour), ch)
		sig := sign(k, unlockMessage(c))
		if _, e := f.r.DeviceKeyStepUpPass(s.ID, badPass(f, ch), ch, pbPub(k), sig); e == nil {
			t.Fatal("a pass for another origin stepped up")
		}
		if _, e := f.r.DeviceKeyStepUpPass(s.ID, p, ch, pbPub(k), sig); e == nil {
			t.Fatal("a challenge refused once was used again")
		}
	})
}
