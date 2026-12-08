package device

import (
	"bytes"
	"encoding/json"
	"sync"
	"testing"

	"agentdashboard/terminal/gateway/internal/audit"
)

// Pass H5d: shared helpers, and review 124's remaining kill rates (T2e-f).
//
// A control (Revoke, Kill) saves its own effect from inside its borrow, because
// persist is deferred there. saveWatch keeps the first save that shows the
// control's effect and every save after it, so a test can tell what the
// registry held at the control's own commit without a later borrow of its own:
// a split commit that lands after the control is seen even when it wins the
// race against the test's next read.

type saveWatch struct {
	mu    sync.Mutex
	mark  func(savedState) bool
	at    *savedState
	later []savedState
}

func watchSaves(t testing.TB, f *fixture, mark func(savedState) bool) *saveWatch {
	t.Helper()
	w := &saveWatch{mark: mark}
	f.r.config.Save = func(b []byte) error {
		var st savedState
		if e := json.Unmarshal(b, &st); e != nil {
			t.Error("unreadable save", e)
			return nil
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.at != nil {
			w.later = append(w.later, st)
		} else if w.mark(st) {
			w.at = &st
		}
		return nil
	}
	return w
}

// held returns the value at the control's save and fails if any later save
// changed it.
func (w *saveWatch) held(t testing.TB, what string, value func(savedState) int) int {
	t.Helper()
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.at == nil {
		t.Fatal("the control never saved its own effect")
	}
	want := value(*w.at)
	for _, st := range w.later {
		if got := value(st); got != want {
			t.Fatalf("%s changed after the control's commit: %d -> %d", what, want, got)
		}
	}
	return want
}

func savedDeviceByID(st savedState, id string) (savedDevice, bool) {
	for _, d := range st.Devices {
		if d.ID == id {
			return d, true
		}
	}
	return savedDevice{}, false
}

func savedCredentials(id string, deviceKey bool) func(savedState) int {
	return func(st savedState) int {
		d, _ := savedDeviceByID(st, id)
		if deviceKey {
			return len(d.DeviceKeys)
		}
		return len(d.Passkeys)
	}
}

func savedRevoked(id string) func(savedState) bool {
	return func(st savedState) bool { d, ok := savedDeviceByID(st, id); return ok && d.Revoked }
}

func savedKilled(st savedState) bool { return st.Killed }

func savedDeviceCount(st savedState) int { return len(st.Devices) }

// reasonName writes one event with the reason and returns its name as logged.
func reasonName(t testing.TB, r audit.Reason) string {
	t.Helper()
	var out bytes.Buffer
	l, e := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	if e = l.Record(audit.StepUpRefused, "", "", audit.RootRoute, r); e != nil {
		t.Fatal(e)
	}
	var ev map[string]any
	if e = json.Unmarshal(out.Bytes(), &ev); e != nil {
		t.Fatal(e)
	}
	name, _ := ev["reason"].(string)
	return name
}

// Review 124 M02 (a grant inserted after Kill): one queued round caught it 9
// times in 10, so run enough rounds that the window is always reached.
func TestBootstrapGrantNeverOutlivesKillInAnyRound(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		code, err := f.sessions.NewBootstrap()
		if err != nil {
			t.Fatal(err)
		}
		var g string
		queuedRegistryCalls(t, f,
			func() { g, _ = f.r.BeginEnrollment(code) },
			func() { f.r.Kill() },
		)
		f.r.with(func(st *registryState) {
			if len(st.grants) != 0 || len(st.challenges) != 0 {
				t.Errorf("round %d: a bootstrap grant was inserted after Kill", round)
			}
		})
		f.r.ClearKill()
		if g != "" {
			if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
				t.Fatalf("round %d: ClearKill revived a bootstrap grant", round)
			}
		}
	}
}

// Review 124 M14 and M17, all six subcases: AddPasskey or AddDeviceKey never
// commits after a Revoke or Kill has committed. The control's own save is the
// reference, so the check no longer depends on winning a later borrow.
func TestCredentialAdditionNeverCommitsAfterTheInvalidation(t *testing.T) {
	for _, deviceKey := range []bool{false, true} {
		for _, control := range []string{"self revoke", "other revoke", "kill"} {
			name := map[bool]string{false: "passkey", true: "devicekey"}[deviceKey]
			t.Run(name+"/"+control, func(t *testing.T) {
				for round := range 10 {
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
					ch := challenge(t, f.r, Binding{SessionID: s.ID}, c)
					cd, ao := registration(3, ch)
					k := key(8)
					pub := marshalKey(&k.PublicKey)
					sig := sign(k, keyMessage("register", ch))
					mark := savedRevoked(d.ID)
					if control == "kill" {
						mark = savedKilled
					}
					w := watchSaves(t, f, mark)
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
						},
					)
					if controlErr != nil {
						t.Fatal(controlErr)
					}
					want := w.held(t, "credential count", savedCredentials(d.ID, deviceKey))
					if got := credentialCount(f, d.ID, deviceKey); got != want {
						t.Fatalf("round %d: credential committed after %s: %d -> %d", round, control, want, got)
					}
					if f.sessions.Allowed(s.ID) {
						t.Fatal("invalidation left the session allowed")
					}
				}
			})
		}
	}
}

// Review 124 M34 and M40: two Revokes of one target, queued so the second
// checks while the first is between its check and its commit.
func TestQueuedRevokesOfOneTargetHaveOneWinner(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		_, actor := enroll(t, f, 2)
		actor = step(t, f, actor, 2, 1)
		ended := 0
		f.sessions.OnEnd(func(id string) {
			if id == s.ID {
				ended++
			}
		})
		call := func() bool { return f.r.Revoke(actor.ID, d.ID) == nil }
		if wins := queuedRegistryWinners(t, f, call, call); wins != 1 {
			t.Fatalf("round %d: one target revoked %d times", round, wins)
		}
		if ended != 1 || f.sessions.Allowed(s.ID) {
			t.Fatalf("round %d: target session not ended exactly once", round)
		}
	}
}
