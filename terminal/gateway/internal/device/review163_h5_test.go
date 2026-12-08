package device

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"io"
	"runtime"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// Pass H5d round 2: review 163's surviving mutants of named controls.

// entryOperation prepares one pairing or sign-in call on a device that has a
// passkey (seed 1), a device key (seed 8) and a stepped-up session.
func entryOperation(t *testing.T, f *fixture, name string) func() {
	t.Helper()
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	switch name {
	case "mint":
		return func() { _, _ = f.r.MintPairingCode(s.ID) }
	case "redeem":
		code := mint(t, f, s.ID)
		return func() { _, _ = f.r.RedeemPairingCode(code) }
	case "pair passkey", "pair key":
		dk := name == "pair key"
		g := pairingGrant(t, f, s.ID)
		ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
		return func() { _, _, _ = finishPair(t, f, g, "", ch, 2, dk) }
	case "sign in key":
		ch, e := f.r.SignInChallenge(DeviceKey)
		if e != nil {
			t.Fatal(e)
		}
		return func() { _, _ = signInKey(t, f, ch) }
	case "sign in passkey":
		ch, e := f.r.SignInChallenge(Assert)
		if e != nil {
			t.Fatal(e)
		}
		id, cd, ad, sig := assertion(1, ch, 2)
		return func() { _, _, _ = f.r.SignInWithPasskey(ch, id, cd, ad, sig) }
	case "sign-in challenge":
		return func() { _, _ = f.r.SignInChallenge(DeviceKey) }
	}
	t.Fatal("unknown operation")
	return nil
}

// R163-3 (and the pairing and sign-in half of R163-4a and R163-10a): in either
// kill-flag window, a pairing or sign-in call refuses before any session call.
func TestEntryOperationsFailClosedInBothKillFlagWindows(t *testing.T) {
	for _, phase := range []string{"killed", "cleared"} {
		for _, name := range []string{"mint", "redeem", "pair passkey", "pair key", "sign in key", "sign in passkey", "sign-in challenge"} {
			t.Run(phase+"/"+name, func(t *testing.T) {
				p := &flagPause{entered: make(chan struct{}), release: make(chan struct{}), reason: phase}
				defer close(p.release)
				log, e := audit.New(p, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
				if e != nil {
					t.Fatal(e)
				}
				f := setupAudited(t, log)
				operation := entryOperation(t, f, name)
				if phase == "cleared" {
					f.r.Kill()
				}
				p.armed.Store(true)
				controlDone := make(chan struct{})
				go func() {
					defer close(controlDone)
					if phase == "killed" {
						f.r.Kill()
					} else {
						f.r.ClearKill()
					}
				}()
				wait(t, p.entered)
				operationDone := make(chan struct{})
				go func() { defer close(operationDone); operation() }()
				select {
				case <-operationDone:
				case <-time.After(2 * time.Second):
					t.Fatal("a session call was made in the kill-flag window")
				}
				p.armed.Store(false)
				t.Cleanup(func() { wait(t, controlDone) })
			})
		}
	}
}

// R163-4a and R163-10a: the session commit of a pairing or sign-in happens
// under the registry lock. Paused inside it, no registry call and no Kill can
// cross; afterwards Kill leaves nothing live.
func TestPairingAndSignInSessionCommitsHoldTheRegistry(t *testing.T) {
	for _, name := range []string{"pair passkey", "pair key", "sign in key", "sign in passkey"} {
		t.Run(name, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			var once, unblockOnce sync.Once
			unblock := func() { unblockOnce.Do(func() { close(release) }) }
			defer unblock()
			f := setup(t)
			operation := entryOperation(t, f, name)
			f.sessionRandom.observe = func() { once.Do(func() { close(entered); <-release }) }
			done := make(chan struct{})
			go func() { defer close(done); operation() }()
			wait(t, entered)
			probe := make(chan error, 1)
			go func() { _, e := f.r.Challenge(Binding{}, Assert); probe <- e }()
			killed := make(chan struct{})
			go func() { defer close(killed); f.r.Kill() }()
			split := false
			select {
			case <-probe:
				split = true
			case <-time.After(25 * time.Millisecond):
			}
			unblock()
			wait(t, done)
			wait(t, killed)
			if split {
				t.Fatal("registry traffic crossed an unfinished session commit")
			}
			if _, e := f.r.Challenge(Binding{}, Assert); auditReason(e) != audit.Killed {
				t.Fatal("kill did not remain authoritative", e)
			}
			f.r.with(func(st *registryState) {
				if len(st.grants) != 0 || len(st.challenges) != 0 {
					t.Error("capabilities left after Kill")
				}
			})
		})
	}
}

// R163-1: an issuer that is only a tombstone (no device entry) is refused.
func TestSavedIssuerMustBeADeviceNotOnlyATombstone(t *testing.T) {
	paired := storedDevice("dev-b", 0, 1, 16, 20)
	paired.IssuerID = "dev-a"
	tbl, _ := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3})
	saved := encodeState(map[string]*Device{"dev-b": paired}, map[string]bool{"dev-a": true, "dev-b": true}, false)
	if _, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Saved: saved}); e == nil {
		t.Fatal("a tombstone-only issuer was accepted")
	}
}

// R163-2: once a lockout has expired, five more failures lock out again.
func TestPairingLockoutTriggersAgainAfterItExpires(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	for range 5 {
		_, _ = f.r.RedeemPairingCode("bad")
	}
	f.clock.Advance(2 * time.Minute)
	code := mint(t, f, s.ID)
	for range 5 {
		if _, e := f.r.RedeemPairingCode("bad"); e == nil {
			t.Fatal("bad code accepted")
		}
	}
	if _, e := f.r.RedeemPairingCode(code); e == nil {
		t.Fatal("the second lockout never triggered")
	}
}

// R163-3: a session ended while MintPairingCode waits for the registry cannot
// mint. The session check happens under the registry lock, not before it.
func TestPairingMintChecksTheSessionUnderTheLock(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		old := runtime.GOMAXPROCS(1)
		f.r.mu.Lock()
		var minted string
		done := make(chan struct{})
		ready := make(chan struct{})
		go func() { defer close(done); close(ready); minted, _ = f.r.MintPairingCode(s.ID) }()
		wait(t, ready)
		for range 5 {
			runtime.Gosched()
		}
		f.sessions.Revoke(s.ID)
		f.r.mu.Unlock()
		wait(t, done)
		runtime.GOMAXPROCS(old)
		if minted != "" {
			t.Fatalf("round %d: an ended session minted a code", round)
		}
	}
}

// R163-4b: a pairing never commits across Kill and ClearKill.
func TestPairingCannotCrossKillAndClear(t *testing.T) {
	for _, dk := range []bool{false, true} {
		t.Run(string(pairingCeremony(dk)), func(t *testing.T) {
			for round := range 20 {
				f := setup(t)
				_, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				g := pairingGrant(t, f, s.ID)
				ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
				w := watchSaves(t, f, savedKilled)
				var next session.Session
				queuedRegistryCalls(t, f,
					func() { _, next, _ = finishPair(t, f, g, "", ch, 2, dk) },
					func() { f.r.Kill(); f.r.ClearKill() },
				)
				want := w.held(t, "device count", savedDeviceCount)
				f.r.with(func(st *registryState) {
					if len(st.devices) != want {
						t.Errorf("round %d: a pre-Kill grant paired after Kill and ClearKill", round)
					}
				})
				if f.sessions.Allowed(next.ID) {
					t.Fatalf("round %d: a pre-Kill grant left an allowed session", round)
				}
			}
		})
	}
}

// R163-4c: two grants pairing the same credential at once: one owner.
func TestTwoGrantsCannotPairOneCredential(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for round := range 20 {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			g1 := pairingGrant(t, f, s.ID)
			g2 := pairingGrant(t, f, s.ID)
			c1 := challenge(t, f.r, Binding{GrantID: g1}, pairingCeremony(dk))
			c2 := challenge(t, f.r, Binding{GrantID: g2}, pairingCeremony(dk))
			n := queuedRegistryWinners(t, f,
				func() bool { _, _, e := finishPair(t, f, g1, "", c1, 50, dk); return e == nil },
				func() bool { _, _, e := finishPair(t, f, g2, "", c2, 50, dk); return e == nil },
			)
			if n != 1 {
				t.Fatalf("round %d: one credential paired %d devices", round, n)
			}
			f.r.with(func(st *registryState) {
				if len(st.devices) != 2 {
					t.Errorf("round %d: %d devices hold one credential", round, len(st.devices)-1)
				}
			})
		}
	}
}

// R163-5: a redeemed grant never outlives an issuer revocation or a Kill.
func TestPairingRedeemNeverOutlivesTheInvalidation(t *testing.T) {
	for _, control := range []string{"issuer revoke", "kill"} {
		t.Run(control, func(t *testing.T) {
			for round := range 20 {
				f := setup(t)
				d, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				code := mint(t, f, s.ID)
				var g string
				queuedRegistryCalls(t, f,
					func() { g, _ = f.r.RedeemPairingCode(code) },
					func() {
						if control == "kill" {
							f.r.Kill()
						} else if e := f.r.Revoke(s.ID, d.ID); e != nil {
							t.Error(e)
						}
					},
				)
				f.r.with(func(st *registryState) {
					if len(st.grants) != 0 {
						t.Errorf("round %d: a grant outlived %s", round, control)
					}
				})
				if control == "kill" {
					f.r.ClearKill()
				}
				if g != "" {
					if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
						t.Fatalf("round %d: a grant redeemed across %s issued a challenge", round, control)
					}
				}
			}
		})
	}
}

// R163-6: a paired device never takes a tombstoned or live device's ID.
func TestPairingNeverReusesADeviceID(t *testing.T) {
	for _, dk := range []bool{false, true} {
		f := setup(t)
		gone, _ := enroll(t, f, 1)
		if e := f.r.Reset(); e != nil {
			t.Fatal(e)
		}
		issuer, s := enroll(t, f, 2)
		s = step(t, f, s, 2, 1)
		for i, taken := range []string{gone.ID, issuer.ID} {
			g := pairingGrant(t, f, s.ID)
			ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
			raw, e := base64.RawURLEncoding.DecodeString(taken)
			if e != nil || len(raw) != 16 {
				t.Fatal("unexpected device ID shape", e)
			}
			f.r.config.Random = io.MultiReader(bytes.NewReader(raw), &seededReader{n: uint64(7000 + i)})
			d, _, e := finishPair(t, f, g, "", ch, byte(30+i), dk)
			if e != nil {
				t.Fatal(e)
			}
			if d.ID == taken {
				t.Fatalf("a paired device took the ID of %s", map[int]string{0: "a tombstone", 1: "a live device"}[i])
			}
		}
		if ids := f.r.CredentialIDs(issuer.ID); len(ids) != 1 {
			t.Fatal("the issuer was overwritten")
		}
	}
}

// R163-7: a grant whose issuer is missing issues nothing.
func TestGrantOfAMissingIssuerIsRefused(t *testing.T) {
	f := setup(t)
	f.r.with(func(st *registryState) {
		st.grants[sha256.Sum256([]byte("orphan"))] = grant{expires: f.clock.Now().Add(10 * time.Minute), issuer: "missing"}
	})
	for _, c := range []Ceremony{Register, DeviceKey} {
		if _, e := f.r.Challenge(Binding{GrantID: "orphan"}, c); e == nil {
			t.Fatal("a missing issuer's grant issued a challenge")
		}
	}
}

// R163-8: a failed sign-in burns its challenge.
func TestFailedSignInBurnsTheChallenge(t *testing.T) {
	t.Run("key", func(t *testing.T) {
		f, _ := keyedSignIn(t)
		ch, _ := f.r.SignInChallenge(DeviceKey)
		k := key(8)
		if _, _, e := f.r.SignInWithKey(ch, marshalKey(&k.PublicKey), []byte{0x30}); e == nil {
			t.Fatal("bad signature signed in")
		}
		if _, e := signInKey(t, f, ch); e == nil {
			t.Fatal("a failed key sign-in left its challenge usable")
		}
	})
	t.Run("passkey", func(t *testing.T) {
		f, _ := keyedSignIn(t)
		ch, _ := f.r.SignInChallenge(Assert)
		id, cd, ad, sig := assertion(1, ch, 2)
		if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, []byte{0x30}); e == nil {
			t.Fatal("bad signature signed in")
		}
		if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
			t.Fatal("a failed passkey sign-in left its challenge usable")
		}
	})
}

// R163-9: sign-in audit writes happen after the registry lock is released.
func TestSignInAuditIsOutsideTheLock(t *testing.T) {
	for _, name := range []string{"sign in key", "sign in passkey"} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			call := entryOperation(t, f, name)
			w := &blockingRegistryWriter{entered: make(chan struct{}), release: make(chan struct{})}
			l, e := audit.New(w, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
			if e != nil {
				t.Fatal(e)
			}
			f.r.config.Audit = l
			var releaseOnce sync.Once
			free := func() { releaseOnce.Do(func() { close(w.release) }) }
			t.Cleanup(free)
			done := make(chan struct{})
			go func() { defer close(done); call() }()
			wait(t, w.entered)
			probe := make(chan struct{})
			go func() { defer close(probe); f.r.StepUpFresh("missing", time.Minute) }()
			select {
			case <-probe:
			case <-time.After(2 * time.Second):
				free()
				wait(t, done)
				t.Fatal("sign-in audit holds the registry lock")
			}
			free()
			wait(t, done)
		})
	}
}

// R163-10b: a sign-in never leaves an allowed session across Revoke or across
// Kill and ClearKill.
func TestSignInNeverOutlivesTheInvalidation(t *testing.T) {
	for _, withKey := range []bool{false, true} {
		for _, control := range []string{"revoke", "kill and clear"} {
			t.Run(map[bool]string{false: "passkey", true: "key"}[withKey]+"/"+control, func(t *testing.T) {
				for round := range 20 {
					f, d := keyedSignIn(t)
					_, actor := enroll(t, f, 2)
					actor = step(t, f, actor, 2, 1)
					c := Assert
					if withKey {
						c = DeviceKey
					}
					ch, e := f.r.SignInChallenge(c)
					if e != nil {
						t.Fatal(e)
					}
					id, cd, ad, sig := assertion(1, ch, 2)
					var next session.Session
					queuedRegistryCalls(t, f,
						func() {
							if withKey {
								k := key(8)
								_, next, _ = f.r.SignInWithKey(ch, marshalKey(&k.PublicKey), sign(k, keyMessage("assert", ch)))
							} else {
								_, next, _ = f.r.SignInWithPasskey(ch, id, cd, ad, sig)
							}
						},
						func() {
							if control == "revoke" {
								if e := f.r.Revoke(actor.ID, d.ID); e != nil {
									t.Error(e)
								}
							} else {
								f.r.Kill()
								f.r.ClearKill()
							}
						},
					)
					if f.sessions.Allowed(next.ID) {
						t.Fatalf("round %d: sign-in left an allowed session across %s", round, control)
					}
				}
			})
		}
	}
}

// R163-10c: two passkey sign-ins with the same sign count: one wins.
func TestPasskeySignInsWithOneCountHaveOneWinner(t *testing.T) {
	for round := range 20 {
		f, _ := keyedSignIn(t)
		calls := make([]func() bool, 2)
		for i := range calls {
			ch, e := f.r.SignInChallenge(Assert)
			if e != nil {
				t.Fatal(e)
			}
			id, cd, ad, sig := assertion(1, ch, 2)
			calls[i] = func() bool { _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); return e == nil }
		}
		if n := queuedRegistryWinners(t, f, calls...); n != 1 {
			t.Fatalf("round %d: one sign count admitted %d sign-ins", round, n)
		}
	}
}

// R163-11: a verified count is saved even when the session rotation fails, so
// a restart cannot replay it.
func TestVerifiedCountIsSavedWhenRotationFails(t *testing.T) {
	t.Run("step-up", func(t *testing.T) {
		f, sv := savingSetup(t)
		d, s := enroll(t, f, 1)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		id, cd, ad, sig := assertion(1, ch, 1)
		f.sessionRandom.fail = true
		if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
			t.Fatal("rotation failure not reported")
		}
		f.sessionRandom.fail = false
		r, tbl := restored(t, f, sv.last)
		item, e := tbl.Create(d.ID)
		if e != nil {
			t.Fatal(e)
		}
		ch, e = r.Challenge(Binding{SessionID: item.ID}, Assert)
		if e != nil {
			t.Fatal(e)
		}
		id, cd, ad, sig = assertion(1, ch, 1)
		if _, e := r.StepUp(item.ID, ch, id, cd, ad, sig); e == nil {
			t.Fatal("a count verified before a failed rotation replayed after a restart")
		}
	})
	t.Run("passkey sign-in", func(t *testing.T) {
		f, sv := savingSetup(t)
		enroll(t, f, 1)
		ch, _ := f.r.SignInChallenge(Assert)
		id, cd, ad, sig := assertion(1, ch, 1)
		calls := 0
		f.sessionRandom.observe = func() {
			calls++
			if calls == 2 {
				f.sessionRandom.fail = true
			}
		}
		if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
			t.Fatal("rotation failure not reported")
		}
		f.sessionRandom.observe, f.sessionRandom.fail = nil, false
		ch, _ = f.r.SignInChallenge(Assert)
		id, cd, ad, sig = assertion(1, ch, 1)
		if _, _, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
			t.Fatal("a count verified before a failed rotation replayed")
		}
		r, _ := restored(t, f, sv.last)
		ch, _ = r.SignInChallenge(Assert)
		id, cd, ad, sig = assertion(1, ch, 1)
		if _, _, e := r.SignInWithPasskey(ch, id, cd, ad, sig); e == nil {
			t.Fatal("a count verified before a failed rotation replayed after a restart")
		}
	})
}

// R163-12: the sign-in challenge collision guard, an entropy failure, and the
// cap under queued contention.
func TestSignInChallengeCollisionEntropyAndQueuedCap(t *testing.T) {
	t.Run("collision", func(t *testing.T) {
		f, _ := keyedSignIn(t)
		ch, e := f.r.SignInChallenge(DeviceKey)
		if e != nil {
			t.Fatal(e)
		}
		f.r.config.Random = io.MultiReader(bytes.NewReader(ch), &seededReader{n: 6100})
		other, e := f.r.SignInChallenge(Assert)
		if e != nil || bytes.Equal(other, ch) {
			t.Fatal("a repeated draw replaced a live sign-in challenge", e)
		}
		if _, e := signInKey(t, f, ch); e != nil {
			t.Fatal("the live challenge was overwritten", e)
		}
	})
	t.Run("entropy", func(t *testing.T) {
		f := setup(t)
		f.r.config.Random = bytes.NewReader(nil)
		if ch, e := f.r.SignInChallenge(DeviceKey); auditReason(e) != audit.DeviceEntropy || ch != nil {
			t.Fatal("a sign-in challenge without entropy", e)
		}
	})
	t.Run("queued cap", func(t *testing.T) {
		for round := range 10 {
			f := setup(t)
			calls := make([]func() bool, maxSignIn+4)
			for i := range calls {
				calls[i] = func() bool { _, e := f.r.SignInChallenge(DeviceKey); return e == nil }
			}
			if n := queuedRegistryWinners(t, f, calls...); n != maxSignIn {
				t.Fatalf("round %d: the sign-in cap admitted %d", round, n)
			}
		}
	})
}

// R163-13: review 124's M06 and M25 over 20 rounds, like M02.
func TestEnrollmentNeverCrossesKillAndClearInAnyRound(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		g := f.grant(t)
		ch := challenge(t, f.r, Binding{GrantID: g}, Register)
		cd, ao := registration(1, ch)
		w := watchSaves(t, f, savedKilled)
		var enrolled session.Session
		queuedRegistryCalls(t, f,
			func() { _, enrolled, _ = f.r.FinishEnrollment(g, "lane-1", ch, cd, ao) },
			func() { f.r.Kill(); f.r.ClearKill() },
		)
		want := w.held(t, "device count", savedDeviceCount)
		f.r.with(func(st *registryState) {
			if len(st.devices) != want {
				t.Errorf("round %d: a pre-Kill grant enrolled after Kill and ClearKill", round)
			}
		})
		if f.sessions.Allowed(enrolled.ID) {
			t.Fatalf("round %d: a pre-Kill grant left an allowed session", round)
		}
	}
}

func TestResetNeverLeavesAnEnrolledOrphanInAnyRound(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		enroll(t, f, 1)
		g := f.grant(t)
		ch := challenge(t, f.r, Binding{GrantID: g}, Register)
		cd, ao := registration(2, ch)
		var item session.Session
		var resetErr error
		queuedRegistryCalls(t, f,
			func() { resetErr = f.r.Reset() },
			func() { _, item, _ = f.r.FinishEnrollment(g, "lane-2", ch, cd, ao) },
		)
		if resetErr != nil {
			t.Fatal(resetErr)
		}
		f.r.with(func(st *registryState) {
			if len(st.devices) != 0 {
				t.Errorf("round %d: Reset left a device", round)
			}
		})
		if f.sessions.Allowed(item.ID) {
			t.Fatalf("round %d: Reset left an enrolled session allowed", round)
		}
	}
}

// R163-14: SignInChallenge accepts only the two sign-in ceremonies.
func TestSignInChallengeRefusesUnknownCeremonies(t *testing.T) {
	f := setup(t)
	for _, c := range []Ceremony{"", "bogus", Register} {
		if _, e := f.r.SignInChallenge(c); e == nil {
			t.Fatalf("sign-in challenge for ceremony %q", c)
		}
	}
}
