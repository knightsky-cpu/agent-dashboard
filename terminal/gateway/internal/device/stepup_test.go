package device

import (
	"bytes"
	"testing"
	"time"
)

// Missing signature verification, count storage, rotation or freshness fails here.
func TestStepUpRotatesAndPersistsCounter(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	if f.r.StepUpFresh(s.ID, 5*time.Minute) {
		t.Fatal("enrollment is not a step-up")
	}
	next := step(t, f, s, 1, 1)
	if next.ID == s.ID || f.sessions.Allowed(s.ID) || !f.sessions.Allowed(next.ID) || !next.StepUp.Equal(f.clock.Now()) {
		t.Fatal("session not rotated with fresh step-up")
	}
	ch := challenge(t, f.r, Binding{SessionID: next.ID}, Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	if _, e := f.r.StepUp(next.ID, ch, id, cd, ad, sig); e == nil {
		t.Fatal("sign count not persisted")
	}
	if !f.sessions.Allowed(next.ID) {
		t.Fatal("bad step-up ended valid session")
	}
	for _, age := range []time.Duration{0, 2 * time.Minute, 5 * time.Minute, 5*time.Minute + time.Nanosecond} {
		f.clock.mu.Lock()
		f.clock.now = next.StepUp.Add(age)
		f.clock.mu.Unlock()
		if got := f.r.StepUpFresh(next.ID, 5*time.Minute); got != (age <= 5*time.Minute) {
			t.Fatal("freshness boundary", age, got)
		}
	}
	if f.r.StepUpFresh(next.ID, 0) || f.r.StepUpFresh(next.ID, -time.Second) {
		t.Fatal("nonpositive freshness window")
	}
}
func TestStepUpRefusals(t *testing.T) {
	for _, mode := range []string{"other credential", "other session", "register ceremony", "devicekey ceremony", "unknown challenge", "reused", "expired", "ended", "invalid signature", "wrong origin", "revoked", "killed"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			d, s := enroll(t, f, 1)
			_, other := enroll(t, f, 2)
			b := Binding{SessionID: s.ID}
			c := Assert
			if mode == "other session" {
				b.SessionID = other.ID
			}
			if mode == "register ceremony" {
				c = Register
			}
			if mode == "devicekey ceremony" {
				c = DeviceKey
			}
			ch := challenge(t, f.r, b, c)
			seed := byte(1)
			if mode == "other credential" {
				seed = 2
			}
			id, cd, ad, sig := assertion(seed, ch, 1)
			switch mode {
			case "unknown challenge":
				ch = bytes.Repeat([]byte{97}, 32)
			case "expired":
				f.clock.Advance(2 * time.Minute)
			case "ended":
				f.sessions.Revoke(s.ID)
			case "invalid signature":
				sig[0] ^= 1
			case "wrong origin":
				cd = bytes.ReplaceAll(cd, []byte(origin), []byte("https://beta.invalid:8843"))
			case "reused":
				_, _ = f.r.StepUp(s.ID, ch, id, cd, ad, sig)
			case "revoked":
				if e := f.r.Revoke(s.ID, d.ID); e != nil {
					t.Fatal(e)
				}
			case "killed":
				f.r.Kill()
			}
			if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
				t.Fatal("invalid step-up accepted")
			}
		})
	}
}
func TestChallengeBurnedOnBadAttempt(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, nil); e == nil {
		t.Fatal("missing signature")
	}
	if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
		t.Fatal("failed challenge replayed")
	}
}
func TestPasskeyAdditionCapsOwnershipDuplicatesAndFreshness(t *testing.T) {
	for _, age := range []time.Duration{0, 5 * time.Minute, 5*time.Minute + time.Nanosecond} {
		t.Run(age.String(), func(t *testing.T) {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			f.clock.Advance(age)
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
			cd, ao := registration(3, ch)
			e := f.r.AddPasskey(s.ID, ch, cd, ao)
			if (e == nil) != (age <= 5*time.Minute) {
				t.Fatal("add-passkey freshness", e)
			}
		})
	}
	f := setup(t)
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	for seed := byte(2); seed <= 5; seed++ {
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
		cd, ao := registration(seed, ch)
		e := f.r.AddPasskey(s.ID, ch, cd, ao)
		if (e == nil) != (seed <= 4) {
			t.Fatal("passkey cap", seed, e)
		}
	}
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	id, cd, ad, sig := assertion(4, ch, 1)
	if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e != nil {
		t.Fatal("fourth passkey cannot step up", e)
	}
	_ = d
	for _, mode := range []string{"no stepup", "duplicate own", "duplicate other", "duplicate revoked", "wrong session", "wrong ceremony", "reused", "expired", "revoked", "killed", "bad registration"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			d, s := enroll(t, f, 1)
			other, os := enroll(t, f, 2)
			if mode != "no stepup" {
				s = step(t, f, s, 1, 1)
			}
			b := Binding{SessionID: s.ID}
			c := Register
			seed := byte(3)
			switch mode {
			case "duplicate own":
				seed = 1
			case "duplicate other", "duplicate revoked":
				seed = 2
			case "wrong session":
				b.SessionID = os.ID
			case "wrong ceremony":
				c = Assert
			}
			ch := challenge(t, f.r, b, c)
			cd, ao := registration(seed, ch)
			switch mode {
			case "duplicate revoked":
				if e := f.r.Revoke(os.ID, other.ID); e != nil {
					t.Fatal(e)
				}
			case "expired":
				f.clock.Advance(2 * time.Minute)
			case "revoked":
				_ = f.r.Revoke(s.ID, d.ID)
			case "killed":
				f.r.Kill()
			case "bad registration":
				ao = nil
			case "reused":
				if e := f.r.AddPasskey(s.ID, ch, cd, ao); e != nil {
					t.Fatal(e)
				}
			}
			if e := f.r.AddPasskey(s.ID, ch, cd, ao); e == nil {
				t.Fatal("invalid passkey addition")
			}
		})
	}
}
func TestEnrollmentDuplicateCredential(t *testing.T) {
	f := setup(t)
	enroll(t, f, 1)
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(1, ch)
	if _, _, e := f.r.FinishEnrollment(g, "lane-2", ch, cd, ao); e == nil {
		t.Fatal("duplicate enrollment credential")
	}
}
