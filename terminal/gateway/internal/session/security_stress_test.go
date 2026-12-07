package session

import (
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type inertTimer struct{}

func (inertTimer) Stop() bool { return true }

// No live timers or retained fake-timer lists in the repeated contention tests.
// Public operations still execute their real expiry, entropy and timer paths.
func contentionTable(t *testing.T) *Table {
	t.Helper()
	table, err := New(Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Minute, BootstrapTTL: time.Minute, BootstrapAttempts: 10,
		Now: func() time.Time { return time.Unix(100, 0) }, AfterFunc: func(time.Duration, func()) Timer { return inertTimer{} }, Random: &counterReader{}})
	if err != nil {
		t.Fatal(err)
	}
	return table
}

// Split killed-check/issue transactions (helper or IIFE) can insert state after
// Kill's sweep. Queue many callers on the same start barrier; join them before
// asking whether an ID or code survived. No assertion depends on a race's winner.
func TestConcurrentKillLeavesNoAuthority(t *testing.T) {
	for _, operation := range []string{"Create", "NewBootstrap", "Rotate"} {
		t.Run(operation, func(t *testing.T) {
			for round := 0; round < 2048; round++ {
				table := contentionTable(t)
				table.config.Now = func() time.Time { runtime.Gosched(); return time.Unix(100, 0) }
				old, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				start := make(chan struct{})
				ready := make(chan struct{}, 9)
				var workers sync.WaitGroup
				values := make([]string, 8)
				for i := range values {
					workers.Add(1)
					go func() {
						defer workers.Done()
						ready <- struct{}{}
						<-start
						if operation == "Rotate" {
							next, _ := table.Rotate(old.ID, PairingRotation)
							values[i] = next.ID
						} else if operation == "Create" {
							item, _ := table.Create("device-1")
							values[i] = item.ID
						} else {
							values[i], _ = table.NewBootstrap()
						}
					}()
				}
				workers.Add(1)
				go func() { defer workers.Done(); ready <- struct{}{}; <-start; table.Kill() }()
				for range 9 {
					waitForSignal(t, ready)
				}
				close(start)
				joinContenders(t, &workers)
				for _, value := range values {
					if operation != "NewBootstrap" {
						if table.Allowed(value) {
							t.Fatalf("session survived Kill, round %d", round)
						}
					} else if table.UseBootstrap(value) {
						t.Fatalf("bootstrap survived Kill, round %d", round)
					}
				}
				table.ClearKill()
				if operation == "NewBootstrap" {
					for _, value := range values {
						if table.UseBootstrap(value) {
							t.Fatalf("bootstrap revived after ClearKill, round %d", round)
						}
					}
				}
			}
		})
	}
}

// Splitting validation from consumption can admit the same credential twice.
// Reuse a clean table, but mint a different credential for every joined round.
// This is bounded stress: readiness and yielding Now raise contention, while
// the larger round budget also covers short helper transactions under load.
func TestContendedCredentialsHaveOneWinner(t *testing.T) {
	for _, kind := range []string{"bootstrap", "ticket"} {
		t.Run(kind, func(t *testing.T) {
			table := contentionTable(t)
			table.config.Now = func() time.Time { runtime.Gosched(); return time.Unix(100, 0) }
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			for round := 0; round < 16384; round++ {
				var value string
				if kind == "bootstrap" {
					value, err = table.NewBootstrap()
				} else {
					value, err = table.MintTicket(item.ID)
				}
				if err != nil {
					t.Fatal(err)
				}
				start := make(chan struct{})
				ready := make(chan struct{}, 8)
				var workers sync.WaitGroup
				var winners atomic.Int32
				for range 8 {
					workers.Add(1)
					go func() {
						defer workers.Done()
						ready <- struct{}{}
						<-start
						ok := false
						if kind == "bootstrap" {
							ok = table.UseBootstrap(value)
						} else {
							ok = table.UseTicket(item.ID, value)
						}
						if ok {
							winners.Add(1)
						}
					}()
				}
				for range 8 {
					waitForSignal(t, ready)
				}
				close(start)
				joinContenders(t, &workers)
				if winners.Load() != 1 {
					t.Fatalf("%s admitted %d times, round %d", kind, winners.Load(), round)
				}
			}
		})
	}
}

// Revocation is a completed barrier: concurrent calls may succeed before it,
// but every caller's subsequent call must be denied after it has returned.
func TestRevocationBarrierForFrameCalls(t *testing.T) {
	for _, end := range []string{"Revoke", "RevokeDevice"} {
		for _, operation := range []string{"Allowed", "Touch", "MintTicket", "UseTicket"} {
			t.Run(end+"/"+operation, func(t *testing.T) {
				for round := 0; round < 16; round++ {
					func() {
						table := contentionTable(t)
						item, err := table.Create("device-1")
						if err != nil {
							t.Fatal(err)
						}
						other, err := table.Create("device-2")
						if err != nil {
							t.Fatal(err)
						}
						grant, err := table.MintTicket(item.ID)
						if err != nil {
							t.Fatal(err)
						}
						invoke := func() bool {
							switch operation {
							case "Allowed":
								return table.Allowed(item.ID)
							case "Touch":
								return table.Touch(item.ID)
							case "MintTicket":
								_, err := table.MintTicket(item.ID)
								return err == nil
							default:
								return table.UseTicket(item.ID, grant)
							}
						}
						pause := newTablePause()
						defer pause.unblock()
						table.config.Now = func() time.Time { pause.wait(); return time.Unix(100, 0) }
						pause.armed.Store(true)
						start, revoked := make(chan struct{}), make(chan struct{})
						ready := make(chan struct{}, 8)
						var workers sync.WaitGroup
						for range 8 {
							workers.Add(1)
							go func() {
								defer workers.Done()
								ready <- struct{}{}
								<-start
								invoke()
								<-revoked
								for range 32 {
									if invoke() {
										t.Error("frame call admitted after revocation returned")
										return
									}
								}
							}()
						}
						for range 8 {
							waitForSignal(t, ready)
						}
						close(start)
						waitForSignal(t, pause.entered)
						go func() {
							if end == "Revoke" {
								table.Revoke(item.ID)
							} else {
								table.RevokeDevice(item.DeviceID)
							}
							close(revoked)
						}()
						assertContenderBlocked(t, end, revoked)
						pause.unblock()
						joinContenders(t, &workers)
						if table.Allowed(item.ID) || table.Touch(item.ID) || table.UseTicket(item.ID, grant) {
							t.Fatal("revoked authority survived")
						}
						if !table.Allowed(other.ID) {
							t.Fatal("unrelated device revoked")
						}
					}()
				}
			})
		}
	}
}

// Get must return a value snapshot while Touch changes the live entry. Rotate
// changes the active ID concurrently; missing snapshots of retired IDs are fine.
// Helper goroutines retaining a live map/entry, and value-receiver copies that
// move reads outside with, are detected by -race against these writers.
func TestSnapshotsOverlapTouchAndRotate(t *testing.T) {
	table := contentionTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	var active atomic.Value
	active.Store(item.ID)
	start := make(chan struct{})
	var workers sync.WaitGroup
	for role := 0; role < 4; role++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			for range 512 {
				id := active.Load().(string)
				switch role {
				case 0:
					snapshot, ok := table.Get(id)
					if ok && (snapshot.ID != id || snapshot.DeviceID != "device-1") {
						t.Error("snapshot is not a consistent value")
					}
				case 1:
					table.Touch(id)
				case 2:
					next, err := table.Rotate(id, PairingRotation)
					if err == nil {
						active.Store(next.ID)
					}
				case 3:
					table.ClearKill()
				}
				runtime.Gosched()
			}
		}()
	}
	close(start)
	done := make(chan struct{})
	go func() { workers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("snapshot workers hung")
	}
	table.Kill()
}

func joinContenders(t *testing.T, workers *sync.WaitGroup) {
	t.Helper()
	done := make(chan struct{})
	go func() { workers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("contention workers hung")
	}
}

// End callbacks are a deterministic observation point between individually
// revoked IDs. All of the device's sessions must already be invalid there:
// rotating a still-live sibling would create a replacement missed by a stale
// ID snapshot. Atomic revocation allows re-entry but leaves nothing to rotate.
func TestDeviceRevokeCallbacksSeeNoRotatableSession(t *testing.T) {
	table := contentionTable(t)
	var targets []Session
	for range 3 {
		item, err := table.Create("device-1")
		if err != nil {
			t.Fatal(err)
		}
		targets = append(targets, item)
	}
	other, err := table.Create("device-2")
	if err != nil {
		t.Fatal(err)
	}
	var attempted atomic.Bool
	var replacements []Session
	var ended atomic.Int32
	table.OnEnd(func(string) {
		ended.Add(1)
		if !attempted.CompareAndSwap(false, true) {
			return
		}
		for _, item := range targets {
			next, err := table.Rotate(item.ID, StepUpRotation)
			if err == nil {
				replacements = append(replacements, next)
			}
		}
	})
	done := make(chan struct{})
	go func() { table.RevokeDevice("device-1"); close(done) }()
	waitForSignal(t, done)
	for _, item := range targets {
		if table.Allowed(item.ID) {
			t.Error("old session survived device revoke")
		}
	}
	for _, item := range replacements {
		if table.Allowed(item.ID) {
			t.Error("rotated session survived device revoke")
		}
	}
	if len(replacements) != 0 {
		t.Error("end callback could rotate a session being revoked")
	}
	if ended.Load() != 3 {
		t.Fatalf("device end callbacks=%d want=3", ended.Load())
	}
	if !table.Allowed(other.ID) {
		t.Fatal("unrelated device revoked")
	}
}

// The scan-only phase of a split RevokeDevice (or Kill without a bootstrap)
// has no clock/entropy/audit seam,
// so no existing pause can select its unlock. Bound the search instead: eight
// live rotation chains contend with revoke in every joined round. Yielding at
// the existing Now seam keeps lock contenders active without production hooks.
// A replacement made between scan and end must be refused after revoke returns.
func TestDeviceRevokeAgainstRotationChains(t *testing.T) {
	testEndAgainstRotationChains(t, false)
}

func TestKillAgainstRotationChains(t *testing.T) {
	testEndAgainstRotationChains(t, true)
}

func testEndAgainstRotationChains(t *testing.T, kill bool) {
	t.Helper()
	for round := 0; round < 2048; round++ {
		table := contentionTable(t)
		table.config.Now = func() time.Time { runtime.Gosched(); return time.Unix(100, 0) }
		var originals [8]Session
		for i := range originals {
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			originals[i] = item
		}
		other, err := table.Create("device-2")
		if err != nil {
			t.Fatal(err)
		}
		var mu sync.Mutex
		ended := make(map[string]int)
		table.OnEnd(func(id string) { mu.Lock(); ended[id]++; mu.Unlock() })
		start := make(chan struct{})
		ready := make(chan struct{}, 9)
		var workers sync.WaitGroup
		var replacements [8][]Session
		for i, old := range originals {
			workers.Add(1)
			go func() {
				defer workers.Done()
				ready <- struct{}{}
				<-start
				for step := 0; step < 8; step++ {
					next, err := table.Rotate(old.ID, Rotation(step%2))
					if err != nil {
						return
					}
					replacements[i] = append(replacements[i], next)
					old = next
				}
			}()
		}
		workers.Add(1)
		go func() {
			defer workers.Done()
			ready <- struct{}{}
			<-start
			if kill {
				table.Kill()
			} else {
				table.RevokeDevice("device-1")
			}
		}()
		for range 9 {
			waitForSignal(t, ready)
		}
		close(start)
		joinContenders(t, &workers)
		for i, original := range originals {
			for _, item := range append([]Session{original}, replacements[i]...) {
				if table.Allowed(item.ID) {
					t.Fatalf("rotated session survived completed end (Kill=%v), round %d", kill, round)
				}
				if ended[item.ID] != 1 {
					t.Fatalf("device end callbacks=%d, want 1, round %d", ended[item.ID], round)
				}
			}
		}
		if kill {
			if ended[other.ID] != 1 || table.Allowed(other.ID) {
				t.Fatal("Kill missed unrelated device")
			}
			if _, err := table.Create("device-1"); err == nil {
				t.Fatal("Kill permitted new authority")
			}
		} else if ended[other.ID] != 0 || !table.Allowed(other.ID) {
			t.Fatal("unrelated device revoked")
		}
	}
}
