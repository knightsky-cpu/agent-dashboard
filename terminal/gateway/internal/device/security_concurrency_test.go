package device

import (
	"bytes"
	"crypto/elliptic"
	"crypto/sha256"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
)

// All inputs are made before releasing the barrier. Distinct credentials keep
// duplicate checks from hiding a reused bootstrap, grant or challenge.
func TestBootstrapContentionHasOneGrant(t *testing.T) {
	for range 20 {
		f := setup(t)
		code, e := f.sessions.NewBootstrap()
		if e != nil {
			t.Fatal(e)
		}
		calls := make([]func() bool, 8)
		for i := range calls {
			calls[i] = func() bool { _, e := f.r.BeginEnrollment(code); return e == nil }
		}
		if n := contend(t, calls...); n != 1 {
			t.Fatalf("bootstrap yielded %d grants", n)
		}
	}
}

// Independent sessions share a credential, so rotation of one session cannot
// hide a stale credential read or an out-of-lock count/backup-state write.
// The mixed-count variant also needs the lead's -race run for escaped writes.
func TestConcurrentPasskeyCountersNeverRegress(t *testing.T) {
	for _, same := range []bool{true, false} {
		for round := range 20 {
			f := setup(t)
			d, first := enroll(t, f, 1)
			calls := make([]func() bool, 8)
			counts := make([]uint32, 8)
			for i := range calls {
				s := first
				if i != 0 {
					var e error
					s, e = f.sessions.Create(d.ID)
					if e != nil {
						t.Fatal(e)
					}
				}
				ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
				count := uint32(i + 1)
				if same {
					count = 1
				}
				id, cd, ad, _ := assertion(1, ch, count)
				ad[32] = 13
				if count%2 == 0 {
					ad[32] = 29
				}
				h := sha256.Sum256(cd)
				sig := sign(key(1), append(bytes.Clone(ad), h[:]...))
				calls[i] = func() bool {
					_, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig)
					if e == nil {
						counts[i] = count
					}
					return e == nil
				}
			}
			wins := contend(t, calls...)
			if wins == 0 || same && wins != 1 {
				t.Fatalf("round %d: count replay winners %d", round, wins)
			}
			var maximum uint32
			for _, c := range counts {
				if c > maximum {
					maximum = c
				}
			}
			f.r.with(func(st *registryState) {
				c := st.devices[d.ID].Passkeys[0]
				if c.SignCount != maximum || c.BackedUp != (maximum%2 == 0) || !bytes.Equal(c.ID, bytes.Repeat([]byte{1}, 16)) || !c.PublicKey.Equal(&key(1).PublicKey) {
					t.Errorf("stored credential torn or regressed: count=%d want=%d backup=%v", c.SignCount, maximum, c.BackedUp)
				}
			})
			s, e := f.sessions.Create(d.ID)
			if e != nil {
				t.Fatal(e)
			}
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
			id, cd, ad, sig := assertion(1, ch, maximum)
			if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); auditReason(e) != audit.WebauthnSignCount {
				t.Fatalf("replayed maximum count accepted: %v", e)
			}
		}
	}
}

func TestConcurrentCredentialAdditionsKeepCapsAndUniqueness(t *testing.T) {
	for range 20 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		calls := make([]func() bool, 4)
		for i := range calls {
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
			cd, ao := registration(byte(i+3), ch)
			calls[i] = func() bool { return f.r.AddPasskey(s.ID, ch, cd, ao) == nil }
		}
		if n := contend(t, calls...); n != 3 {
			t.Fatalf("passkey cap admitted %d additions", n)
		}
		f.r.with(func(st *registryState) {
			if len(st.devices[d.ID].Passkeys) != 4 {
				t.Error("passkey cap exceeded or committed addition lost")
			}
		})
		other, os := enroll(t, f, 2)
		os = step(t, f, os, 2, 1)
		// Distinct devices contend for exactly the same public key.
		sessions := []session.Session{s, os}
		owners := []Device{d, other}
		accepted := make([]bool, 2)
		calls = make([]func() bool, 2)
		k := key(8)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		for i, item := range sessions {
			ch := challenge(t, f.r, Binding{SessionID: item.ID}, DeviceKey)
			sig := sign(k, keyMessage("register", ch))
			calls[i] = func() bool { accepted[i] = f.r.AddDeviceKey(item.ID, ch, pub, sig) == nil; return accepted[i] }
		}
		if n := contend(t, calls...); n != 1 {
			t.Fatalf("duplicate key has %d owners", n)
		}
		owner := 0
		if accepted[1] {
			owner = 1
		}
		if e := f.r.Revoke(sessions[owner].ID, owners[owner].ID); e != nil {
			t.Fatal(e)
		}
		remaining := sessions[1-owner]
		ch := challenge(t, f.r, Binding{SessionID: remaining.ID}, DeviceKey)
		if e := f.r.AddDeviceKey(remaining.ID, ch, pub, sign(k, keyMessage("register", ch))); auditReason(e) != audit.DeviceDuplicateKey {
			t.Fatalf("revoked key moved to active device: %v", e)
		}
	}
}

func TestRevokeRacesEveryDeviceOperation(t *testing.T) {
	for _, self := range []bool{true, false} {
		for _, name := range []string{"step", "key step", "fresh", "add passkey", "add key"} {
			t.Run(map[bool]string{true: "self", false: "other"}[self]+"/"+name, func(t *testing.T) {
				for range 20 {
					f := setup(t)
					d, s := enroll(t, f, 1)
					s = step(t, f, s, 1, 1)
					addKey(t, f, s.ID, 8)
					actor, e := f.sessions.Create(d.ID)
					if e != nil {
						t.Fatal(e)
					}
					if !self {
						_, actor = enroll(t, f, 2)
						actor = step(t, f, actor, 2, 1)
					}
					var next session.Session
					var call func() bool
					ceremony := Assert
					if name == "add passkey" {
						ceremony = Register
					}
					if name == "key step" || name == "add key" {
						ceremony = DeviceKey
					}
					ch := challenge(t, f.r, Binding{SessionID: s.ID}, ceremony)
					switch name {
					case "step":
						id, cd, ad, sig := assertion(1, ch, 2)
						call = func() bool { var e error; next, e = f.r.StepUp(s.ID, ch, id, cd, ad, sig); return e == nil }
					case "key step":
						k := key(8)
						pub := elliptic.Marshal(k.Curve, k.X, k.Y)
						sig := sign(k, keyMessage("assert", ch))
						call = func() bool { var e error; next, e = f.r.DeviceKeyStepUp(s.ID, ch, pub, sig); return e == nil }
					case "fresh":
						call = func() bool { return f.r.StepUpFresh(s.ID, 5*time.Minute) }
					case "add passkey":
						cd, ao := registration(3, ch)
						call = func() bool { return f.r.AddPasskey(s.ID, ch, cd, ao) == nil }
					case "add key":
						k := key(9)
						pub := elliptic.Marshal(k.Curve, k.X, k.Y)
						sig := sign(k, keyMessage("register", ch))
						call = func() bool { return f.r.AddDeviceKey(s.ID, ch, pub, sig) == nil }
					}
					var revokeErr error
					contend(t, call, func() bool { revokeErr = f.r.Revoke(actor.ID, d.ID); return revokeErr == nil })
					if revokeErr != nil {
						t.Fatal(revokeErr)
					}
					if f.sessions.Allowed(s.ID) || f.sessions.Allowed(next.ID) || f.r.StepUpFresh(s.ID, time.Hour) || f.r.StepUpFresh(next.ID, time.Hour) {
						t.Fatal("revoked device has a live or fresh session")
					}
					if call() {
						t.Fatal("operation allowed after revoke returned")
					}
					if _, e := f.r.Challenge(Binding{SessionID: s.ID}, Assert); e == nil {
						t.Fatal("revoked session issued a challenge")
					}
				}
			})
		}
	}
}

// The pause is in a real session call (entropy or OnEnd), after registry
// checks. A malformed challenge needs no session call once pending challenges
// have been consumed. Its completion before release exposes a split commit.
func TestKillWaitsForSessionCommit(t *testing.T) {
	for _, name := range []string{"bootstrap", "enroll", "step", "key step", "self revoke", "other revoke", "reset"} {
		t.Run(name, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			var once, unblockOnce sync.Once
			unblock := func() { unblockOnce.Do(func() { close(release) }) }
			defer unblock()
			pause := func() { once.Do(func() { close(entered); <-release }) }
			armed := false
			f := setupWithTimers(t, nil, func(time.Duration, func()) session.Timer {
				return observedStop{func() {
					if armed {
						pause()
					}
				}}
			})
			operation := killOperation(t, f, name)
			// Arm only after setup: consuming the bootstrap must pause at the
			// timer Stop inside UseBootstrap, rather than at registry entropy.
			armed = name == "bootstrap"
			if name == "self revoke" || name == "other revoke" || name == "reset" {
				f.sessions.OnEnd(func(string) { pause() })
			} else {
				f.sessionRandom.observe = pause
			}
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
			if !split {
				select {
				case <-probe:
				case <-time.After(3 * time.Second):
					t.Fatal("probe stalled after session release")
				}
			}
			if split {
				t.Fatal("Kill/registry traffic crossed an unfinished session commit")
			}
			if _, e := f.r.Challenge(Binding{}, Assert); auditReason(e) != audit.Killed {
				t.Fatal("kill did not remain authoritative", e)
			}
			f.r.with(func(st *registryState) {
				if len(st.grants) != 0 || len(st.challenges) != 0 {
					t.Error("session commit left capabilities after Kill")
				}
			})
		})
	}
}

// OnEnd may inspect the session table, but never calls the Registry. This pins
// the supported callback contract without introducing a reverse lock order.
func TestSessionCallbacksCompleteWithoutRegistryReentry(t *testing.T) {
	for _, name := range []string{"step", "key step", "self revoke", "other revoke", "reset"} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			operation := killOperation(t, f, name)
			var calls int
			f.sessions.OnEnd(func(id string) {
				calls++
				if f.sessions.Allowed(id) {
					t.Error("callback observed ended session as allowed")
				}
				_, _ = f.sessions.Get(id)
			})
			done := make(chan struct{})
			go func() { defer close(done); operation() }()
			wait(t, done)
			if calls == 0 {
				t.Fatal("session end callback not invoked")
			}
		})
	}
}

// A refusal normally emits no registry event. If an audit is added to this
// path, a blocking writer must still leave independent registry work possible.
func TestBootstrapRefusalAuditCannotHoldRegistry(t *testing.T) {
	f := setup(t)
	w := &blockingRegistryWriter{entered: make(chan struct{}), release: make(chan struct{})}
	var once sync.Once
	release := func() { once.Do(func() { close(w.release) }) }
	defer release()
	log, e := audit.New(w, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = log
	done := make(chan error, 1)
	go func() { _, e := f.r.BeginEnrollment("unknown"); done <- e }()
	select {
	case e := <-done:
		if auditReason(e) != audit.DeviceBootstrap {
			t.Fatal("wrong refusal", e)
		}
	case <-w.entered:
		probe := make(chan struct{})
		go func() { defer close(probe); _, _ = f.r.Challenge(Binding{}, Assert) }()
		select {
		case <-probe:
		case <-time.After(100 * time.Millisecond):
			release()
			wait(t, probe)
			<-done
			t.Fatal("bootstrap refusal audit blocked registry traffic")
		}
		release()
		if e := <-done; auditReason(e) != audit.DeviceBootstrap {
			t.Fatal(e)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("bootstrap refusal stalled")
	}
}

// The session entropy seam runs after assertion verification. The credential
// must already contain that assertion's count and backup state when rotation
// begins, including when rotation fails. Inspect directly here: acquiring the
// Registry again from this session seam would reverse the supported lock order.
func TestPasskeyStateCommittedBeforeSessionRotation(t *testing.T) {
	for _, failRotation := range []bool{false, true} {
		t.Run(map[bool]string{false: "success", true: "entropy-failure"}[failRotation], func(t *testing.T) {
			f := setup(t)
			d, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
			id, cd, ad, _ := assertion(1, ch, 2)
			ad[32] = 29
			h := sha256.Sum256(cd)
			sig := sign(key(1), append(bytes.Clone(ad), h[:]...))
			observed := false
			f.sessionRandom.fail = failRotation
			f.sessionRandom.observe = func() {
				observed = true
				c := f.r.state.devices[d.ID].Passkeys[0]
				if c.SignCount != 2 || !c.BackedUp {
					t.Errorf("rotation saw uncommitted credential: count=%d backup=%v", c.SignCount, c.BackedUp)
				}
			}
			_, err := f.r.StepUp(s.ID, ch, id, cd, ad, sig)
			if (err != nil) != failRotation || !observed {
				t.Fatalf("rotation seam not exercised: observed=%v err=%v", observed, err)
			}
			f.sessionRandom.observe = nil
			f.sessionRandom.fail = false
			replay, e := f.sessions.Create(d.ID)
			if e != nil {
				t.Fatal(e)
			}
			ch = challenge(t, f.r, Binding{SessionID: replay.ID}, Assert)
			id, cd, ad, sig = assertion(1, ch, 2)
			if _, e := f.r.StepUp(replay.ID, ch, id, cd, ad, sig); auditReason(e) != audit.WebauthnSignCount {
				t.Fatal("verified count lost after rotation", e)
			}
		})
	}
}

// This bounded overlap is primarily a -race target on the lead's cgo-enabled
// machine. Fixtures, readers and clocks use their production serialization;
// no test goroutine changes Config while operations are running.
func TestAllRegistryOperationsOverlap(t *testing.T) {
	for range 10 {
		f := setup(t)
		target, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		addKey(t, f, s.ID, 8)
		_, actor := enroll(t, f, 2)
		actor = step(t, f, actor, 2, 1)
		g := f.grant(t)
		enrollCh := challenge(t, f.r, Binding{GrantID: g}, Register)
		ec, ea := registration(3, enrollCh)
		assertCh := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		id, cd, ad, sig := assertion(1, assertCh, 2)
		registerCh := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
		rc, ra := registration(4, registerCh)
		keyCh := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		k := key(8)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		proof := sign(k, keyMessage("assert", keyCh))
		addProof := sign(key(9), keyMessage("register", keyCh))
		pub9 := elliptic.Marshal(k.Curve, key(9).X, key(9).Y)
		code, e := f.sessions.NewBootstrap()
		if e != nil {
			t.Fatal(e)
		}
		var enrolled, stepped, keyStepped session.Session
		calls := []func() bool{
			func() bool { _, e := f.r.BeginEnrollment(code); return e == nil },
			func() bool { _, e := f.r.Challenge(Binding{SessionID: s.ID}, Assert); return e == nil },
			func() bool {
				_, ss, e := f.r.FinishEnrollment(g, "lane-3", enrollCh, ec, ea)
				enrolled = ss
				return e == nil
			},
			func() bool { ss, e := f.r.StepUp(s.ID, assertCh, id, cd, ad, sig); stepped = ss; return e == nil },
			func() bool { return f.r.AddPasskey(s.ID, registerCh, rc, ra) == nil },
			func() bool { return f.r.AddDeviceKey(s.ID, keyCh, pub9, addProof) == nil },
			func() bool { ss, e := f.r.DeviceKeyStepUp(s.ID, keyCh, pub, proof); keyStepped = ss; return e == nil },
			func() bool { return f.r.StepUpFresh(s.ID, time.Minute) },
			func() bool { return f.r.Revoke(actor.ID, target.ID) == nil },
			func() bool { return f.r.Reset() == nil },
			func() bool { f.r.Kill(); return true },
			func() bool { f.r.ClearKill(); return true },
		}
		contend(t, calls...)
		f.r.Kill()
		for _, item := range []session.Session{s, actor, enrolled, stepped, keyStepped} {
			if f.sessions.Allowed(item.ID) || f.r.StepUpFresh(item.ID, time.Minute) {
				t.Error("overlap left live authorization after Kill")
			}
		}
		f.r.with(func(st *registryState) {
			if len(st.grants) != 0 || len(st.challenges) != 0 {
				t.Error("overlap left capabilities after Kill")
			}
		})
	}
}

// Freshness crosses its boundary between the operation's sweep/take and its
// final authorization check; the challenge itself is still well within TTL.
// An early StepUpFresh helper followed by a separate commit admits this proof.
func TestCredentialAdditionChecksFreshnessAtCommit(t *testing.T) {
	for _, name := range []string{"passkey", "devicekey"} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			f.clock.Advance(5*time.Minute - time.Nanosecond)
			ceremony := Register
			if name == "devicekey" {
				ceremony = DeviceKey
			}
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, ceremony)
			start := f.clock.Now()
			calls := 0
			f.r.config.Now = func() time.Time {
				calls++
				if calls <= 2 {
					return start
				}
				return start.Add(2 * time.Nanosecond)
			}
			var err error
			if name == "passkey" {
				cd, ao := registration(3, ch)
				err = f.r.AddPasskey(s.ID, ch, cd, ao)
			} else {
				k := key(9)
				pub := elliptic.Marshal(k.Curve, k.X, k.Y)
				err = f.r.AddDeviceKey(s.ID, ch, pub, sign(k, keyMessage("register", ch)))
			}
			if auditReason(err) != audit.DeviceStaleStepUp {
				t.Fatalf("stale authorization committed: %v", err)
			}
		})
	}
}
