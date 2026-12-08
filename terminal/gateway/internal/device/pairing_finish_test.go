package device

import (
	"agentdashboard/terminal/gateway/internal/session"
	"bytes"
	"crypto/elliptic"
	"reflect"
	"testing"
	"time"
)

type pairAPI interface {
	FinishPairing(string, string, []byte, []byte, []byte) (Device, session.Session, error)
	FinishPairingKey(string, string, []byte, []byte, []byte) (Device, session.Session, error)
}

func pairer(t testing.TB, r *Registry) pairAPI {
	t.Helper()
	p, ok := any(r).(pairAPI)
	if !ok {
		t.Fatal("registry has no pairing completion")
	}
	return p
}
func pairingGrant(t testing.TB, f *fixture, sid string) string {
	t.Helper()
	return redeem(t, f, mint(t, f, sid))
}
func finishPair(t testing.TB, f *fixture, g, label string, ch []byte, seed byte, deviceKey bool) (Device, session.Session, error) {
	t.Helper()
	if deviceKey {
		k := key(seed)
		return pairer(t, f.r).FinishPairingKey(g, label, ch, elliptic.Marshal(k.Curve, k.X, k.Y), sign(k, keyMessage("register", ch)))
	}
	cd, ao := registration(seed, ch)
	return pairer(t, f.r).FinishPairing(g, label, ch, cd, ao)
}
func pairingCeremony(deviceKey bool) Ceremony {
	if deviceKey {
		return DeviceKey
	}
	return Register
}
func TestPairingFinishRoundTrip(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for _, label := range []string{"", "lane-2"} {
			t.Run(string(pairingCeremony(dk))+label, func(t *testing.T) {
				f := setup(t)
				issuer, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				g := pairingGrant(t, f, s.ID)
				ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
				var ended []string
				f.sessions.OnEnd(func(id string) { ended = append(ended, id) })
				d, next, e := finishPair(t, f, g, label, ch, 2, dk)
				if e != nil {
					t.Fatal(e)
				}
				want := label
				if want == "" {
					want = "Paired device"
				}
				issuerField := reflect.ValueOf(d).FieldByName("IssuerID")
				if !issuerField.IsValid() || issuerField.String() != issuer.ID {
					t.Fatal("issuer missing")
				}
				if d.ID == issuer.ID || d.Label != want || d.Revoked || !d.Created.Equal(f.clock.Now()) || next.DeviceID != d.ID || !f.sessions.Allowed(next.ID) {
					t.Fatal("paired metadata")
				}
				if dk {
					if len(d.DeviceKeys) != 1 || len(d.Passkeys) != 0 {
						t.Fatal("paired keys")
					}
				} else if len(d.Passkeys) != 1 || len(d.DeviceKeys) != 0 {
					t.Fatal("paired passkeys")
				}
				if len(ended) != 1 || ended[0] == next.ID || f.sessions.Allowed(ended[0]) {
					t.Fatal("pairing did not rotate")
				}
				if _, _, e = finishPair(t, f, g, label, ch, 3, dk); e == nil {
					t.Fatal("pairing grant reused")
				}
				if _, e = f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
					t.Fatal("used grant revived")
				}
				if dk {
					ch = challenge(t, f.r, Binding{SessionID: next.ID}, DeviceKey)
					k := key(2)
					if _, e := f.r.DeviceKeyStepUp(next.ID, ch, elliptic.Marshal(k.Curve, k.X, k.Y), sign(k, keyMessage("assert", ch))); e != nil {
						t.Fatal("paired key unusable", e)
					}
				} else {
					step(t, f, next, 2, 1)
				}
			})
		}
	}
}
func TestPairingGrantCannotEnrollThroughBootstrapPath(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	g := pairingGrant(t, f, s.ID)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(2, ch)
	if _, _, e := f.r.FinishEnrollment(g, "lane-2", ch, cd, ao); e == nil {
		t.Fatal("pairing grant bypassed pairing rotation and issuer recording")
	}
	// Wrong endpoint must not burn a valid pairing grant or challenge.
	if _, _, e := pairer(t, f.r).FinishPairing(g, "", ch, cd, ao); e != nil {
		t.Fatal(e)
	}
}
func TestPairingFinishRefusals(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for _, mode := range []string{"unknown grant", "empty grant", "bootstrap grant", "wrong grant", "wrong ceremony", "session challenge", "expired challenge", "expired grant", "revoked issuer", "killed", "clear kill", "reset", "bad proof", "bad label", "duplicate", "device entropy", "session entropy", "rotation entropy"} {
			t.Run(string(pairingCeremony(dk))+"/"+mode, func(t *testing.T) {
				f := setup(t)
				issuer, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				if dk && mode == "duplicate" {
					addKey(t, f, s.ID, 2)
				}
				g := pairingGrant(t, f, s.ID)
				if mode == "bootstrap grant" {
					g = f.grant(t)
				}
				if mode == "expired grant" {
					f.clock.Advance(9 * time.Minute)
				}
				c := pairingCeremony(dk)
				if mode == "wrong ceremony" {
					c = Assert
				}
				// Assert is not grant-authorized, so use the other supported grant ceremony.
				if c == Assert {
					c = Register
					if !dk {
						c = DeviceKey
					}
				}
				b := Binding{GrantID: g}
				if mode == "session challenge" {
					b = Binding{SessionID: s.ID}
				}
				// Bootstrap grants must continue to refuse device-key challenges.
				if mode == "bootstrap grant" && dk {
					if _, e := f.r.Challenge(b, DeviceKey); e == nil {
						t.Fatal("bootstrap key ceremony")
					}
					return
				}
				ch := challenge(t, f.r, b, c)
				label := ""
				seed := byte(2)
				switch mode {
				case "unknown grant":
					g = "unknown"
				case "empty grant":
					g = ""
				case "wrong grant":
					g = pairingGrant(t, f, s.ID)
				case "expired challenge":
					f.clock.Advance(2 * time.Minute)
				case "expired grant":
					f.clock.Advance(time.Minute)
				case "revoked issuer":
					if e := f.r.Revoke(s.ID, issuer.ID); e != nil {
						t.Fatal(e)
					}
				case "killed":
					f.r.Kill()
				case "clear kill":
					f.r.Kill()
					f.r.ClearKill()
				case "reset":
					if e := f.r.Reset(); e != nil {
						t.Fatal(e)
					}
				case "bad proof":
					ch = bytes.Repeat([]byte{99}, 32)
				case "bad label":
					label = "bad\n"
				case "duplicate":
					if !dk {
						seed = 1
					}
				case "device entropy":
					f.r.config.Random = bytes.NewReader(nil)
				case "session entropy":
					f.sessionRandom.fail = true
				case "rotation entropy":
					calls := 0
					f.sessionRandom.observe = func() {
						calls++
						if calls == 2 {
							f.sessionRandom.fail = true
						}
					}
				}
				var ended []string
				f.sessions.OnEnd(func(id string) { ended = append(ended, id) })
				if _, out, e := finishPair(t, f, g, label, ch, seed, dk); e == nil || out.ID != "" {
					t.Fatal("invalid pairing accepted", e)
				}
				if mode == "rotation entropy" {
					if len(ended) != 1 || f.sessions.Allowed(ended[0]) {
						t.Fatal("failed rotation left intermediate session alive")
					}
				}
				if mode == "rotation entropy" || mode == "session entropy" {
					f.r.with(func(st *registryState) {
						if len(st.devices) != 1 {
							t.Error("failed pairing published device")
						}
					})
				}
			})
		}
	}
}
func TestPairingGrantAndChallengeDeadlines(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for _, kind := range []string{"grant", "challenge"} {
			for _, delta := range []time.Duration{-1, 0, 1} {
				t.Run(string(pairingCeremony(dk))+kind+delta.String(), func(t *testing.T) {
					f := setup(t)
					_, s := enroll(t, f, 1)
					s = step(t, f, s, 1, 1)
					g := pairingGrant(t, f, s.ID)
					if kind == "grant" {
						f.clock.Advance(9 * time.Minute)
					}
					ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
					age := 2*time.Minute + delta
					if kind == "grant" {
						age = time.Minute + delta
					}
					f.clock.Advance(age)
					_, _, e := finishPair(t, f, g, "", ch, 2, dk)
					if (e == nil) != (delta < 0) {
						t.Fatal("deadline", e)
					}
				})
			}
		}
	}
}
func TestPairingIssuerRevokeCancelsOnlyPendingPairing(t *testing.T) {
	f := setup(t)
	issuer, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	g := pairingGrant(t, f, s.ID)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	paired, next, e := finishPair(t, f, g, "", ch, 2, false)
	if e != nil {
		t.Fatal(e)
	}
	g = pairingGrant(t, f, s.ID)
	ch = challenge(t, f.r, Binding{GrantID: g}, Register)
	code := mint(t, f, s.ID)
	if e := f.r.Revoke(s.ID, issuer.ID); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		if len(st.codes) != 0 || len(st.grants) != 0 || len(st.challenges) != 0 {
			t.Error("revocation retained issuer capabilities")
		}
	})
	if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
		t.Fatal("issuer code survived")
	}
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("issuer grant survived")
	}
	if _, _, e := finishPair(t, f, g, "", ch, 3, false); e == nil {
		t.Fatal("mid-ceremony grant survived")
	}
	if !f.sessions.Allowed(next.ID) {
		t.Fatal("already paired device revoked with issuer")
	}
	next = step(t, f, next, 2, 1)
	if e := f.r.Revoke(next.ID, paired.ID); e != nil {
		t.Fatal(e)
	}
}
