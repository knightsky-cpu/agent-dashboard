package device

import (
	"sync"
	"testing"
	"time"
)

func TestPairingContendedCodeHasOneWinner(t *testing.T) {
	for range 10 {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		code := mint(t, f, s.ID)
		calls := make([]func() bool, 16)
		for i := range calls {
			calls[i] = func() bool { _, e := redeemer(t, f.r).RedeemPairingCode(code); return e == nil }
		}
		if wins := contend(t, calls...); wins != 1 {
			t.Fatalf("code winners=%d", wins)
		}
	}
}
func TestPairingRevocationAndKillRaces(t *testing.T) {
	for _, mode := range []string{"revoke redeem", "kill redeem", "revoke passkey", "revoke key", "kill passkey", "kill key", "kill mint"} {
		t.Run(mode, func(t *testing.T) {
			for range 10 {
				f := setup(t)
				issuer, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				code := mint(t, f, s.ID)
				var call func()
				var paired Device
				var nextID, grantID string
				switch mode {
				case "revoke redeem", "kill redeem":
					call = func() { grantID, _ = redeemer(t, f.r).RedeemPairingCode(code) }
				case "kill mint":
					call = func() { _, _ = minter(t, f.r).MintPairingCode(s.ID) }
				default:
					g := redeem(t, f, code)
					dk := mode == "revoke key" || mode == "kill key"
					ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
					call = func() { d, next, _ := finishPair(t, f, g, "", ch, 2, dk); paired = d; nextID = next.ID }
				}
				// Pause an actual operation under the registry lock. Revocation/Kill
				// must wait, then cancel all pending capabilities before returning.
				entered, release := make(chan struct{}), make(chan struct{})
				var once sync.Once
				f.r.config.Now = func() time.Time { once.Do(func() { close(entered); <-release }); return f.clock.Now() }
				done := make(chan struct{})
				go func() { defer close(done); call() }()
				wait(t, entered)
				if f.r.mu.TryLock() {
					f.r.mu.Unlock()
					close(release)
					wait(t, done)
					t.Fatal("pairing escaped registry lock")
				}
				end := make(chan struct{})
				started := make(chan struct{})
				var revokeErr error
				go func() {
					defer close(end)
					close(started)
					if mode[:4] == "kill" {
						f.r.Kill()
					} else {
						revokeErr = f.r.Revoke(s.ID, issuer.ID)
					}
				}()
				wait(t, started)
				close(release)
				wait(t, done)
				wait(t, end)
				if revokeErr != nil {
					t.Fatal(revokeErr)
				}
				f.r.with(func(st *registryState) {
					if len(st.codes) != 0 || len(st.grants) != 0 || len(st.challenges) != 0 {
						t.Error("pending pairing survived issuer invalidation")
					}
				})
				if grantID != "" {
					if _, e := f.r.Challenge(Binding{GrantID: grantID}, Register); e == nil {
						t.Fatal("redeemed grant survived issuer invalidation")
					}
				}
				if mode[:4] == "kill" {
					if f.sessions.Allowed(nextID) {
						t.Fatal("kill retained paired session")
					}
				} else if paired.ID != "" && !f.sessions.Allowed(nextID) {
					t.Fatal("already committed pairing revoked with issuer")
				}
				// The other serialization: invalidation has returned before the operation.
				if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
					t.Fatal("post-invalidation redemption")
				}
			}
		})
	}
}
func TestPairingGrantContention(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for range 10 {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			g := pairingGrant(t, f, s.ID)
			a := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
			b := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
			if n := contend(t, func() bool { _, _, e := finishPair(t, f, g, "", a, 2, dk); return e == nil }, func() bool { _, _, e := finishPair(t, f, g, "", b, 3, dk); return e == nil }); n != 1 {
				t.Fatalf("pairing grant winners=%d", n)
			}
		}
	}
}
