package session

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The pause is below the table API (clock or audit sink). It holds a real
// operation open while a competing end path attempts to enter the table.
// A bounded stack-state handshake proves mutex contention without a sleep.
// Removing a lock or releasing it before the protected work must fail.
type tablePause struct {
	armed            atomic.Bool
	entered, release chan struct{}
}

func newTablePause() *tablePause {
	return &tablePause{entered: make(chan struct{}), release: make(chan struct{})}
}
func (p *tablePause) wait() {
	if p.armed.CompareAndSwap(true, false) {
		close(p.entered)
		<-p.release
	}
}
func (p *tablePause) Write(data []byte) (int, error) { p.wait(); return len(data), nil }
func assertTableLocked(t *testing.T, table *Table) {
	t.Helper()
	if table.mu.TryLock() {
		table.mu.Unlock()
		t.Error("table lock released before protected operation completed")
	}
}

// Mutex waits are not durably blocked in testing/synctest. Wait for the
// contender to reach a mutex wait or return, inspecting only this test process.
// Stack contents never enter fixtures or diagnostics. The deadline is a failure
// bound, not evidence that a goroutine has had enough time to run.
func assertContenderBlocked(t *testing.T, method string, done <-chan struct{}) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			t.Error("operation bypassed held table lock")
			return
		default:
		}
		stack := make([]byte, 64*1024)
		n := runtime.Stack(stack, true)
		if n == len(stack) {
			t.Fatal("stack-state buffer too small")
		}
		for _, goroutine := range strings.Split(string(stack[:n]), "\n\n") {
			if strings.Contains(goroutine, "[sync.Mutex.Lock") && strings.Contains(goroutine, "session.(*Table)."+method+"(") {
				return
			}
		}
		runtime.Gosched()
	}
	t.Fatal("contender neither blocked on mutex nor completed")
}

func TestPerFrameCallsSerialiseWithSessionEnd(t *testing.T) {
	for _, caller := range []string{"Allowed", "Get", "MintTicket", "RevokeDevice"} {
		for _, end := range []string{"Revoke", "Kill", "Rotate", "expiry"} {
			t.Run(caller+"/"+end, func(t *testing.T) {
				func() {
					table, clock := newTable(t)
					first, err := table.Create("device-1")
					if err != nil {
						t.Fatal(err)
					}
					second, err := table.Create("device-1")
					if err != nil {
						t.Fatal(err)
					}
					pause := newTablePause()
					if caller == "RevokeDevice" {
						log, err := audit.New(pause, clock.Now, bytes.NewReader(bytes.Repeat([]byte{8}, 32)))
						if err != nil {
							t.Fatal(err)
						}
						table.config.Audit = log
					} else {
						table.config.Now = func() time.Time { pause.wait(); return clock.Now() }
					}
					var mu sync.Mutex
					ended := make(map[string]int)
					table.OnEnd(func(id string) { mu.Lock(); ended[id]++; mu.Unlock() })
					pause.armed.Store(true)
					firstDone := make(chan struct{})
					go func() {
						defer close(firstDone)
						switch caller {
						case "Allowed":
							table.Allowed(first.ID)
						case "Get":
							table.Get(first.ID)
						case "MintTicket":
							table.MintTicket(first.ID)
						case "RevokeDevice":
							table.RevokeDevice(first.DeviceID)
						}
					}()
					waitForSignal(t, pause.entered)
					assertTableLocked(t, table)
					endDone := make(chan struct{})
					go func() {
						defer close(endDone)
						// For RevokeDevice, target the second ID: whichever
						// map entry is visited first, the two calls overlap.
						switch end {
						case "Revoke":
							table.Revoke(second.ID)
							table.Revoke(first.ID)
						case "Kill":
							table.Kill()
						case "Rotate":
							table.Rotate(second.ID, PairingRotation)
							table.Revoke(first.ID)
						case "expiry":
							clock.Advance(10 * time.Minute)
						}
					}()
					method := end
					if end == "expiry" {
						method = "armLocked.func1"
					}
					assertContenderBlocked(t, method, endDone)
					close(pause.release)
					<-firstDone
					<-endDone
					table.Kill()
					if table.Allowed(first.ID) || table.Allowed(second.ID) {
						t.Error("ended ID still allowed")
					}
					mu.Lock()
					defer mu.Unlock()
					if ended[first.ID] != 1 || ended[second.ID] != 1 {
						t.Error("missing or duplicate end callbacks")
					}
					for _, count := range ended {
						if count != 1 {
							t.Error("duplicate rotated end callback")
						}
					}
				}()
			})
		}
	}
}

// These methods have no per-frame clock read. Holding the mutex while invoking
// each one makes a missing Lock/Unlock pair observable without a race lottery.
func TestTableControlCallsWaitForLock(t *testing.T) {
	for _, caller := range []string{"OnEnd", "ClearKill", "NewBootstrap"} {
		t.Run(caller, func(t *testing.T) {
			func() {
				table, _ := newTable(t)
				table.mu.Lock()
				done := make(chan struct{})
				go func() {
					defer close(done)
					switch caller {
					case "OnEnd":
						table.OnEnd(func(string) {})
					case "ClearKill":
						table.ClearKill()
					case "NewBootstrap":
						table.NewBootstrap()
					}
				}()
				assertContenderBlocked(t, caller, done)
				table.mu.Unlock()
				<-done
				table.Kill()
			}()
		})
	}
}

func realTimerTable(t *testing.T, ttl time.Duration) *Table {
	t.Helper()
	table, err := New(Config{AbsoluteTTL: ttl, IdleTTL: ttl, TicketTTL: ttl, BootstrapTTL: ttl, BootstrapAttempts: 3, Random: &counterReader{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(table.Kill)
	return table
}

// Use actual time.AfterFunc callbacks on independent goroutines. The wrapper
// reports entry/completion only; the production callback still owns cleanup.
func TestTimerCallbacksWaitForTableLock(t *testing.T) {
	for _, kind := range []string{"session", "ticket", "bootstrap"} {
		t.Run(kind, func(t *testing.T) {
			table := realTimerTable(t, time.Second)
			entered, done := make(chan struct{}), make(chan struct{})
			table.config.AfterFunc = func(d time.Duration, f func()) Timer {
				return time.AfterFunc(d, func() {
					// Session deadlines subtract Now, so their duration is
					// slightly shorter than the configured ten milliseconds.
					if d < 100*time.Millisecond {
						close(entered)
						defer close(done)
					}
					f()
				})
			}
			method := "armLocked.func1"
			switch kind {
			case "session":
				table.config.IdleTTL = 10 * time.Millisecond
			case "ticket":
				table.config.TicketTTL = 10 * time.Millisecond
				method = "MintTicket.func1"
			case "bootstrap":
				table.config.BootstrapTTL = 10 * time.Millisecond
				method = "NewBootstrap.func1"
			}
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			if kind == "ticket" {
				if _, err := table.MintTicket(item.ID); err != nil {
					t.Fatal(err)
				}
			}
			if kind == "bootstrap" {
				if _, err := table.NewBootstrap(); err != nil {
					t.Fatal(err)
				}
			}
			var ended atomic.Int32
			table.OnEnd(func(string) { ended.Add(1) })
			func() {
				table.mu.Lock()
				defer table.mu.Unlock()
				waitForSignal(t, entered)
				assertContenderBlocked(t, method, done)
				// All state reads below use the same lock as production.
				if len(table.sessions) != 1 || (kind == "ticket" && len(table.tickets) != 1) || (kind == "bootstrap" && table.bootstrap == nil) || ended.Load() != 0 {
					t.Error("timer callback changed state through held table lock")
				}
			}()
			waitForSignal(t, done)
			table.mu.Lock()
			switch kind {
			case "session":
				if len(table.sessions) != 0 || ended.Load() != 1 {
					t.Error("session callback did not expire")
				}
			case "ticket":
				if len(table.tickets) != 0 {
					t.Error("ticket callback did not expire")
				}
			case "bootstrap":
				if table.bootstrap != nil {
					t.Error("bootstrap callback did not expire")
				}
			}
			table.mu.Unlock()
		})
	}
}
func waitForSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for test handshake")
	}
}

// L13 releases the callback lock after acquiring it, so the held-lock test
// alone is insufficient. Pause its Now read after entry, then try Kill.
func TestSessionTimerSerialisesWithKill(t *testing.T) {
	func() {
		table := realTimerTable(t, 10*time.Millisecond)
		pause := newTablePause()
		table.config.Now = func() time.Time { pause.wait(); return time.Now() }
		item, err := table.Create("device-1")
		if err != nil {
			t.Fatal(err)
		}
		var ended atomic.Int32
		table.OnEnd(func(string) { ended.Add(1) })
		pause.armed.Store(true)
		time.Sleep(20 * time.Millisecond)
		waitForSignal(t, pause.entered)
		assertTableLocked(t, table)
		done := make(chan struct{})
		go func() { table.Kill(); close(done) }()
		assertContenderBlocked(t, "Kill", done)
		close(pause.release)
		<-done

		if ended.Load() != 1 || table.Allowed(item.ID) {
			t.Error("timer/kill did not end session exactly once")
		}
	}()
}

// Also exercise the default timer factory without the handshake wrapper.
// Each iteration waits for timer-driven state removal without calling a public
// validity method that could expire it lazily. Deadlines bound slow runners.
func TestRealTimerCallbacksExpireWithoutTraffic(t *testing.T) {
	for _, kind := range []string{"session", "ticket", "bootstrap"} {
		t.Run(kind, func(t *testing.T) {
			table := realTimerTable(t, time.Second)
			switch kind {
			case "session":
				table.config.IdleTTL = 5 * time.Millisecond
			case "ticket":
				table.config.TicketTTL = 5 * time.Millisecond
			case "bootstrap":
				table.config.BootstrapTTL = 5 * time.Millisecond
			}
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			if kind == "ticket" {
				if _, err := table.MintTicket(item.ID); err != nil {
					t.Fatal(err)
				}
			}
			if kind == "bootstrap" {
				if _, err := table.NewBootstrap(); err != nil {
					t.Fatal(err)
				}
			}
			deadline := time.NewTimer(2 * time.Second)
			defer deadline.Stop()
			poll := time.NewTicker(time.Millisecond)
			defer poll.Stop()
			for {
				select {
				case <-deadline.C:
					t.Fatal("timer callback failed to clean state")
				case <-poll.C:
					table.mu.Lock()
					expired := (kind == "session" && len(table.sessions) == 0) || (kind == "ticket" && len(table.tickets) == 0) || (kind == "bootstrap" && table.bootstrap == nil)
					table.mu.Unlock()
					if expired {
						return
					}
				}
			}
		})
	}
}
