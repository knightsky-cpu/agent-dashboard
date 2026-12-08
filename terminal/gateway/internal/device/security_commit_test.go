package device

import (
	"bytes"
	"crypto/elliptic"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/session"
)

type observedStop struct{ observe func() }

func (s observedStop) Stop() bool { s.observe(); return true }

// Queue operations before allowing the first borrow. A waiter that loses its
// first wake after the mutex starvation threshold gets a handoff on the next
// unlock. That makes a second check/commit borrow yield to an already queued
// operation instead of repeatedly winning the mutex on the same goroutine.
// Only the schedule is controlled here; every assertion checks registry results.
func queuedRegistryCalls(t *testing.T, f *fixture, calls ...func()) {
	t.Helper()
	old := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(old)
	f.r.mu.Lock()
	done := make(chan struct{}, len(calls))
	for _, call := range calls {
		ready := make(chan struct{})
		go func() {
			defer func() { done <- struct{}{} }()
			close(ready)
			call()
		}()
		wait(t, ready)
		runtime.Gosched()
	}
	time.Sleep(3 * time.Millisecond)
	f.r.mu.Unlock()
	f.r.mu.Lock()
	runtime.Gosched()
	f.r.mu.Unlock()
	for range calls {
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("queued registry operation stalled")
		}
	}
}

func queuedRegistryWinners(t *testing.T, f *fixture, calls ...func() bool) int {
	t.Helper()
	var wins atomic.Int32
	queued := make([]func(), len(calls))
	for i, call := range calls {
		queued[i] = func() {
			if call() {
				wins.Add(1)
			}
		}
	}
	queuedRegistryCalls(t, f, queued...)
	return int(wins.Load())
}

func TestBootstrapGrantCannotOutliveKill(t *testing.T) {
	f := setup(t)
	code, err := f.sessions.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	var g string
	queuedRegistryCalls(t, f,
		func() { g, err = f.r.BeginEnrollment(code) },
		func() { f.r.Kill() },
	)
	f.r.with(func(st *registryState) {
		if len(st.grants) != 0 || len(st.challenges) != 0 {
			t.Error("bootstrap inserted a capability after Kill")
		}
	})
	f.r.ClearKill()
	if g != "" {
		ch, e := f.r.Challenge(Binding{GrantID: g}, Register)
		if e == nil {
			cd, ao := registration(1, ch)
			_, s, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
			if e == nil || f.sessions.Allowed(s.ID) {
				t.Error("pre-Kill bootstrap enrolled after ClearKill")
			}
			t.Fatal("ClearKill revived a bootstrap grant")
		}
	}
}

func TestEnrollmentCannotCrossKillAndClear(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(1, ch)
	var enrolled session.Session
	var countAtKill int
	queuedRegistryCalls(t, f,
		func() { _, enrolled, _ = f.r.FinishEnrollment(g, "lane-1", ch, cd, ao) },
		func() {
			f.r.Kill()
			f.r.with(func(st *registryState) { countAtKill = len(st.devices) })
			f.r.ClearKill()
		},
	)
	f.r.with(func(st *registryState) {
		if len(st.devices) != countAtKill {
			t.Error("pre-Kill grant enrolled a device after Kill and ClearKill")
		}
	})
	if f.sessions.Allowed(enrolled.ID) {
		t.Error("pre-Kill grant created an allowed session after Kill and ClearKill")
	}
}

func credentialCount(f *fixture, did string, deviceKey bool) (n int) {
	f.r.with(func(st *registryState) {
		d := st.devices[did]
		if deviceKey {
			n = len(d.DeviceKeys)
		} else {
			n = len(d.Passkeys)
		}
	})
	return
}

func TestCredentialAdditionCannotCrossInvalidation(t *testing.T) {
	for _, deviceKey := range []bool{false, true} {
		for _, control := range []string{"self revoke", "other revoke", "kill"} {
			name := "passkey"
			if deviceKey {
				name = "devicekey"
			}
			t.Run(name+"/"+control, func(t *testing.T) {
				f := setup(t)
				d, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				actor := s
				if control == "other revoke" {
					_, actor = enroll(t, f, 2)
					actor = step(t, f, actor, 2, 1)
				}
				c := Register
				if deviceKey {
					c = DeviceKey
				}
				// Every trial owns a new, unconsumed challenge and a distinct key.
				ch := challenge(t, f.r, Binding{SessionID: s.ID}, c)
				cd, ao := registration(3, ch)
				k := key(8)
				pub := elliptic.Marshal(k.Curve, k.X, k.Y)
				sig := sign(k, keyMessage("register", ch))
				countAtControl := -1
				var controlErr error
				queuedRegistryCalls(t, f,
					func() {
						if deviceKey {
							_ = f.r.AddDeviceKey(s.ID, ch, pub, sig)
						} else {
							_ = f.r.AddPasskey(s.ID, ch, cd, ao)
						}
					},
					func() {
						if control == "kill" {
							f.r.Kill()
						} else {
							controlErr = f.r.Revoke(actor.ID, d.ID)
						}
						countAtControl = credentialCount(f, d.ID, deviceKey)
					},
				)
				if controlErr != nil {
					t.Fatal(controlErr)
				}
				if after := credentialCount(f, d.ID, deviceKey); after != countAtControl {
					t.Fatalf("credential committed after %s returned: %d -> %d", control, countAtControl, after)
				}
				if f.sessions.Allowed(s.ID) {
					t.Fatal("invalidation left session allowed")
				}
				if _, err := f.r.Challenge(Binding{SessionID: s.ID}, c); err == nil {
					t.Fatal("invalidated session issued a fresh challenge")
				}
			})
		}
	}
}

func TestStepUpCountCommitIsAtomic(t *testing.T) {
	f := setup(t)
	d, a := enroll(t, f, 1)
	b, err := f.sessions.Create(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	calls := make([]func(), 2)
	var wins atomic.Int32
	for i, s := range []session.Session{a, b} {
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		id, cd, ad, sig := assertion(1, ch, 1)
		calls[i] = func() {
			if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
				wins.Add(1)
			}
		}
	}
	// The first clock call pauses/yields under the borrowed state; the queued
	// second session must see the first verified count before it can verify.
	f.r.config.Now = func() time.Time { runtime.Gosched(); return f.clock.Now() }
	queuedRegistryCalls(t, f, calls...)
	if wins.Load() != 1 {
		t.Fatalf("same verified count admitted %d sessions", wins.Load())
	}
	f.r.with(func(st *registryState) {
		if st.devices[d.ID].Passkeys[0].SignCount != 1 {
			t.Error("verified count not retained")
		}
	})
}

func TestRevokedFlagPrecedesSessionEnd(t *testing.T) {
	for _, self := range []bool{true, false} {
		f := setup(t)
		d, s := enroll(t, f, 1)
		actor := s
		if !self {
			_, actor = enroll(t, f, 2)
			actor = step(t, f, actor, 2, 1)
		}
		var observed bool
		f.sessions.OnEnd(func(id string) {
			if id != s.ID {
				return
			}
			observed = true
			// The supported callback never reenters Registry. As with the
			// passkey-state test, inspect only at this synchronous commit seam.
			if !f.r.state.devices[d.ID].Revoked {
				t.Error("session end observed uncommitted revoked flag")
			}
		})
		if err := f.r.Revoke(actor.ID, d.ID); err != nil {
			t.Fatal(err)
		}
		if !observed {
			t.Fatal("session end seam not exercised")
		}
	}
}

func TestConcurrentRevokesSameTarget(t *testing.T) {
	for range 10 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		_, actor := enroll(t, f, 2)
		actor = step(t, f, actor, 2, 1)
		var ended atomic.Int32
		f.sessions.OnEnd(func(id string) {
			if id == s.ID {
				ended.Add(1)
				if !f.r.state.devices[d.ID].Revoked {
					t.Error("concurrent revoke ended session before committing revoked flag")
				}
			}
		})
		call := func() bool { return f.r.Revoke(actor.ID, d.ID) == nil }
		if wins := contend(t, call, call); wins != 1 {
			t.Fatalf("same target revoked %d times", wins)
		}
		if ended.Load() != 1 || f.sessions.Allowed(s.ID) {
			t.Fatal("target session not ended exactly once")
		}
	}
}

func TestResetAgainstEnrollmentLeavesNoOrphan(t *testing.T) {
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
			t.Error("Reset left an enrolled device")
		}
	})
	if f.sessions.Allowed(item.ID) {
		t.Fatal("Reset removed device but left enrolled session allowed")
	}
}

func TestDeviceKeyChallengeContention(t *testing.T) {
	for range 20 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		calls := make([]func() bool, 2)
		for i := range calls {
			k := key(byte(i + 8))
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			sig := sign(k, keyMessage("register", ch))
			calls[i] = func() bool { return f.r.AddDeviceKey(s.ID, ch, pub, sig) == nil }
		}
		if wins := queuedRegistryWinners(t, f, calls...); wins != 1 {
			t.Fatalf("single device-key challenge admitted %d keys", wins)
		}
		if credentialCount(f, d.ID, true) != 1 {
			t.Fatal("single challenge stored multiple keys")
		}
	}
}

func TestConcurrentDeviceKeyCap(t *testing.T) {
	for range 20 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		calls := make([]func() bool, 4)
		for i := range calls {
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
			k := key(byte(i + 8))
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			sig := sign(k, keyMessage("register", ch))
			calls[i] = func() bool { return f.r.AddDeviceKey(s.ID, ch, pub, sig) == nil }
		}
		if n := queuedRegistryWinners(t, f, calls...); n != 2 {
			t.Fatalf("device-key cap admitted %d additions", n)
		}
		if credentialCount(f, d.ID, true) != 2 {
			t.Fatal("device-key cap exceeded or addition lost")
		}
	}
}

func TestConcurrentChallengeCap(t *testing.T) {
	for _, sessionBound := range []bool{false, true} {
		for range 30 {
			f := setup(t)
			b := Binding{GrantID: f.grant(t)}
			if sessionBound {
				_, s := enroll(t, f, 1)
				b = Binding{SessionID: s.ID}
			}
			calls := make([]func() bool, 8)
			for i := range calls {
				calls[i] = func() bool { _, e := f.r.Challenge(b, Register); return e == nil }
			}
			if n := queuedRegistryWinners(t, f, calls...); n != 4 {
				t.Fatalf("challenge cap admitted %d challenges", n)
			}
			f.r.with(func(st *registryState) {
				if len(st.challenges) != 4 {
					t.Error("challenge cap exceeded or issuance lost")
				}
			})
		}
	}
}

func TestConcurrentCredentialOwnership(t *testing.T) {
	for _, mode := range []string{"enroll", "passkey", "devicekey"} {
		t.Run(mode, func(t *testing.T) {
			for range 20 {
				f := setup(t)
				calls := make([]func() bool, 8)
				for i := range calls {
					if mode == "enroll" {
						g := f.grant(t)
						ch := challenge(t, f.r, Binding{GrantID: g}, Register)
						cd, ao := registration(100, ch)
						calls[i] = func() bool { _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); return e == nil }
					} else {
						_, s := enroll(t, f, byte(i+1))
						s = step(t, f, s, byte(i+1), 1)
						c := Register
						if mode == "devicekey" {
							c = DeviceKey
						}
						ch := challenge(t, f.r, Binding{SessionID: s.ID}, c)
						cd, ao := registration(100, ch)
						k := key(100)
						pub := elliptic.Marshal(k.Curve, k.X, k.Y)
						sig := sign(k, keyMessage("register", ch))
						calls[i] = func() bool {
							if mode == "devicekey" {
								return f.r.AddDeviceKey(s.ID, ch, pub, sig) == nil
							}
							return f.r.AddPasskey(s.ID, ch, cd, ao) == nil
						}
					}
				}
				if n := queuedRegistryWinners(t, f, calls...); n != 1 {
					t.Fatalf("same credential has %d successful owners", n)
				}
				owners := 0
				f.r.with(func(st *registryState) {
					for _, d := range st.devices {
						if mode == "devicekey" {
							for _, k := range d.DeviceKeys {
								if k.Equal(&key(100).PublicKey) {
									owners++
								}
							}
						} else {
							for _, c := range d.Passkeys {
								if bytes.Equal(c.ID, bytes.Repeat([]byte{100}, 16)) {
									owners++
								}
							}
						}
					}
				})
				if owners != 1 {
					t.Fatalf("same credential stored on %d devices", owners)
				}
			}
		})
	}
}

func TestKillAgainstContinuousCapabilityIssuance(t *testing.T) {
	for range 40 {
		f := setup(t)
		_, s := enroll(t, f, 1)
		g := f.grant(t)
		code, e := f.sessions.NewBootstrap()
		if e != nil {
			t.Fatal(e)
		}
		stop := make(chan struct{})
		calls := []func(){func() { f.r.Kill(); close(stop) }}
		for range 8 {
			calls = append(calls, func() {
				for {
					_, _ = f.r.Challenge(Binding{SessionID: s.ID}, Assert)
					_, _ = f.r.BeginEnrollment(code)
					select {
					case <-stop:
						return
					default:
					}
				}
			})
		}
		queuedRegistryCalls(t, f, calls...)
		f.r.with(func(st *registryState) {
			if len(st.grants) != 0 || len(st.challenges) != 0 {
				t.Error("Kill returned with live capabilities")
			}
		})
		f.r.ClearKill()
		if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
			t.Fatal("old grant revived after ClearKill")
		}
	}
}
