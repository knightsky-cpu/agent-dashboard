package device

import (
	"crypto/elliptic"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func wait(t testing.TB, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatal("concurrency operation stalled")
	}
}
func contend(t *testing.T, calls ...func() bool) int {
	t.Helper()
	start := make(chan struct{})
	ready := make(chan struct{}, len(calls))
	done := make(chan struct{})
	var group sync.WaitGroup
	var wins atomic.Int32
	for _, call := range calls {
		group.Add(1)
		go func() {
			defer group.Done()
			ready <- struct{}{}
			<-start
			if call() {
				wins.Add(1)
			}
		}()
	}
	for range calls {
		<-ready
	}
	close(start)
	go func() { group.Wait(); close(done) }()
	wait(t, done)
	return int(wins.Load())
}

// Different credentials prevent duplicate-ID checks from concealing reuse.
func TestContendedGrantAndChallengeOneWinner(t *testing.T) {
	for range 10 {
		f := setup(t)
		g := f.grant(t)
		a := challenge(t, f.r, Binding{GrantID: g}, Register)
		b := challenge(t, f.r, Binding{GrantID: g}, Register)
		ca, aa := registration(1, a)
		cb, ab := registration(2, b)
		if n := contend(t, func() bool { _, _, e := f.r.FinishEnrollment(g, "lane-1", a, ca, aa); return e == nil }, func() bool { _, _, e := f.r.FinishEnrollment(g, "lane-2", b, cb, ab); return e == nil }); n != 1 {
			t.Fatal("grant winners", n)
		}
		f = setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
		ca, aa = registration(2, ch)
		cb, ab = registration(3, ch)
		if n := contend(t, func() bool { return f.r.AddPasskey(s.ID, ch, ca, aa) == nil }, func() bool { return f.r.AddPasskey(s.ID, ch, cb, ab) == nil }); n != 1 {
			t.Fatal("challenge winners", n)
		}
	}
}
func killOperation(t *testing.T, f *fixture, name string) func() {
	t.Helper()
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	other, _ := enroll(t, f, 2)
	g := f.grant(t)
	b := Binding{SessionID: s.ID}
	switch name {
	case "bootstrap":
		code, e := f.sessions.NewBootstrap()
		if e != nil {
			t.Fatal(e)
		}
		return func() { _, _ = f.r.BeginEnrollment(code) }
	case "grant challenge":
		return func() { _, _ = f.r.Challenge(Binding{GrantID: g}, Register) }
	case "assert challenge", "register challenge", "key challenge":
		c := map[string]Ceremony{"assert challenge": Assert, "register challenge": Register, "key challenge": DeviceKey}[name]
		return func() { _, _ = f.r.Challenge(b, c) }
	case "enroll":
		ch := challenge(t, f.r, Binding{GrantID: g}, Register)
		cd, ao := registration(3, ch)
		return func() { _, _, _ = f.r.FinishEnrollment(g, "lane-3", ch, cd, ao) }
	case "step":
		ch := challenge(t, f.r, b, Assert)
		id, cd, ad, sig := assertion(1, ch, 2)
		return func() { _, _ = f.r.StepUp(s.ID, ch, id, cd, ad, sig) }
	case "add passkey":
		ch := challenge(t, f.r, b, Register)
		cd, ao := registration(3, ch)
		return func() { _ = f.r.AddPasskey(s.ID, ch, cd, ao) }
	case "add key", "key step":
		k := key(8)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		ceremony := "register"
		if name == "key step" {
			addKey(t, f, s.ID, 8)
			ceremony = "assert"
		}
		ch := challenge(t, f.r, b, DeviceKey)
		sig := sign(k, keyMessage(ceremony, ch))
		return func() {
			if name == "add key" {
				_ = f.r.AddDeviceKey(s.ID, ch, pub, sig)
			} else {
				_, _ = f.r.DeviceKeyStepUp(s.ID, ch, pub, sig)
			}
		}
	case "self revoke":
		return func() { _ = f.r.Revoke(s.ID, d.ID) }
	case "other revoke":
		return func() { _ = f.r.Revoke(s.ID, other.ID) }
	case "reset":
		return func() { _ = f.r.Reset() }
	case "fresh":
		return func() { _ = f.r.StepUpFresh(s.ID, 5*time.Minute) }
	}
	t.Fatal("unknown operation")
	return nil
}
func TestKillRacesEveryOperation(t *testing.T) {
	for _, name := range []string{"bootstrap", "grant challenge", "assert challenge", "register challenge", "key challenge", "enroll", "step", "add passkey", "add key", "key step", "self revoke", "other revoke", "reset", "fresh"} {
		t.Run(name, func(t *testing.T) {
			for range 10 {
				f := setup(t)
				operation := killOperation(t, f, name)
				entered := make(chan struct{})
				release := make(chan struct{})
				var once sync.Once
				f.r.config.Now = func() time.Time { once.Do(func() { close(entered); <-release }); return f.clock.Now() }
				done := make(chan struct{})
				go func() { defer close(done); operation() }()
				wait(t, entered)
				if f.r.mu.TryLock() {
					f.r.mu.Unlock()
					close(release)
					wait(t, done)
					t.Fatal("operation escaped registry critical section")
				}
				killed := make(chan struct{})
				go func() { defer close(killed); f.r.Kill() }()
				select {
				case <-killed:
					close(release)
					wait(t, done)
					t.Fatal("kill passed in-flight operation")
				case <-time.After(time.Millisecond):
				}
				close(release)
				wait(t, done)
				wait(t, killed)
				f.r.with(func(st *registryState) {
					if !st.killed || len(st.grants) != 0 || len(st.challenges) != 0 {
						t.Error("kill did not discard capabilities")
					}
					for _, device := range st.devices {
						if _, e := f.sessions.Create(device.ID); e == nil {
							t.Error("session table not killed")
						}
					}
				})
			}
		})
	}
}
func TestRevokeAgainstStepUpNeverRevivesDevice(t *testing.T) {
	for range 10 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		_, actor := enroll(t, f, 2)
		actor = step(t, f, actor, 2, 1)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		id, cd, ad, sig := assertion(1, ch, 1)
		var next string
		n := contend(t, func() bool { ss, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); next = ss.ID; return e == nil }, func() bool { return f.r.Revoke(actor.ID, d.ID) == nil })
		if n < 1 {
			t.Fatal("revocation did not run")
		}
		if f.sessions.Allowed(s.ID) || f.sessions.Allowed(next) || f.r.StepUpFresh(next, time.Minute) {
			t.Fatal("revoked device revived")
		}
		if _, e := f.r.Challenge(Binding{SessionID: next}, Assert); e == nil {
			t.Fatal("revoked device issued capability")
		}
	}
}
