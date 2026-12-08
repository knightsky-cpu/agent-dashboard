package device

import (
	"bytes"
	"encoding/base64"
	"testing"
	"time"
)

// Missing bootstrap consumption, grant checks or session creation break enrollment.
func TestEnrollmentRoundTrip(t *testing.T) {
	f := setup(t)
	code, e := f.sessions.NewBootstrap()
	if e != nil {
		t.Fatal(e)
	}
	g, e := f.r.BeginEnrollment(code)
	if e != nil || g == "" {
		t.Fatal("bootstrap did not yield grant", e)
	}
	if _, e = f.r.BeginEnrollment(code); e == nil {
		t.Fatal("bootstrap reused")
	}
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	if len(ch) != 32 {
		t.Fatal("challenge entropy length")
	}
	cd, ao := registration(1, ch)
	d, s, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
	if e != nil {
		t.Fatal(e)
	}
	raw, e := base64.RawURLEncoding.DecodeString(d.ID)
	if e != nil || len(raw) != 16 || d.Label != "lane-1" || !d.Created.Equal(f.clock.Now()) || len(d.Passkeys) != 1 || len(d.DeviceKeys) != 0 || d.Revoked || s.DeviceID != d.ID || !f.sessions.Allowed(s.ID) || !s.StepUp.IsZero() {
		t.Fatal("invalid enrolled metadata")
	}
	if _, _, e = f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e == nil {
		t.Fatal("grant reused")
	}
	if _, e = f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("used grant issued challenge")
	}
}
func TestBootstrapRefusals(t *testing.T) {
	for _, mode := range []string{"wrong", "expired", "lockout"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			code, _ := f.sessions.NewBootstrap()
			switch mode {
			case "expired":
				f.clock.Advance(10 * time.Minute)
			case "lockout":
				for range 3 {
					_, _ = f.r.BeginEnrollment("wrong")
				}
			case "wrong":
				code = "wrong"
			}
			if _, e := f.r.BeginEnrollment(code); e == nil {
				t.Fatal("bootstrap refused by table but accepted by registry")
			}
		})
	}
}
func TestGrantTTL(t *testing.T) {
	for _, age := range []time.Duration{10*time.Minute - time.Nanosecond, 10 * time.Minute, 10*time.Minute + time.Nanosecond} {
		t.Run(age.String(), func(t *testing.T) {
			f := setup(t)
			g := f.grant(t)
			f.clock.Advance(age)
			_, e := f.r.Challenge(Binding{GrantID: g}, Register)
			if (e == nil) != (age < 10*time.Minute) {
				t.Fatal("grant deadline", e)
			}
		})
	}
}
func TestLabels(t *testing.T) {
	for _, label := range []string{"a", string(bytes.Repeat([]byte{'a'}, 40)), "A z.0_-", "", string(bytes.Repeat([]byte{'a'}, 41)), "tab\t", "é", "x/y", "x\n"} {
		t.Run(label, func(t *testing.T) {
			f := setup(t)
			g := f.grant(t)
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			cd, ao := registration(1, ch)
			_, _, e := f.r.FinishEnrollment(g, label, ch, cd, ao)
			want := label == "a" || len(label) == 40 || label == "A z.0_-"
			if (e == nil) != want {
				t.Fatal("label validation", e)
			}
		})
	}
}
func TestChallengeBindingCapTTLAndCopies(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	b := Binding{GrantID: g}
	first := challenge(t, f.r, b, Register)
	original := bytes.Clone(first)
	first[0] ^= 1
	for range 3 {
		challenge(t, f.r, b, Register)
	}
	if _, e := f.r.Challenge(b, Register); e == nil {
		t.Fatal("fifth challenge accepted")
	}
	cd, ao := registration(1, original)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", original, cd, ao); e != nil {
		t.Fatal("challenge aliases returned buffer", e)
	}
	for _, age := range []time.Duration{2*time.Minute - time.Nanosecond, 2 * time.Minute, 2*time.Minute + time.Nanosecond} {
		f := setup(t)
		g := f.grant(t)
		ch := challenge(t, f.r, Binding{GrantID: g}, Register)
		f.clock.Advance(age)
		cd, ao := registration(1, ch)
		_, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
		if (e == nil) != (age < 2*time.Minute) {
			t.Fatal("challenge deadline", e)
		}
	}
	f = setup(t)
	g = f.grant(t)
	for range 4 {
		challenge(t, f.r, Binding{GrantID: g}, Register)
	}
	f.clock.Advance(2 * time.Minute)
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e != nil {
		t.Fatal("expired challenges did not free capacity", e)
	}
	for _, b := range []Binding{{}, {SessionID: "missing"}, {GrantID: "missing"}, {SessionID: "missing", GrantID: g}} {
		if _, e := f.r.Challenge(b, Register); e == nil {
			t.Fatal("invalid binding")
		}
	}
	for _, c := range []Ceremony{Assert, DeviceKey, "unknown"} {
		if _, e := f.r.Challenge(Binding{GrantID: g}, c); e == nil {
			t.Fatal("grant accepted wrong ceremony")
		}
	}
}
func TestEnrollmentWrongGrantChallengeAndVerification(t *testing.T) {
	for _, mode := range []string{"grant", "challenge", "signature"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			g := f.grant(t)
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			cd, ao := registration(1, ch)
			switch mode {
			case "grant":
				g = f.grant(t)
			case "challenge":
				ch = bytes.Repeat([]byte{99}, 32)
			case "signature":
				cd = []byte(`{}`)
			}
			if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e == nil {
				t.Fatal("invalid enrollment accepted")
			}
		})
	}
}
