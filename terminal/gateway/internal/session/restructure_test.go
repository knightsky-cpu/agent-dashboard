package session

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Moving finish into with must deadlock this reentrant notification, rather
// than silently passing because the callback reads the state directly.
func TestLazyExpiryEndCallbacksReenterTable(t *testing.T) {
	for _, operation := range []string{"Allowed", "Get", "Touch", "MintTicket", "UseTicket"} {
		for _, deadline := range []string{"idle", "absolute"} {
			t.Run(operation+"/"+deadline, func(t *testing.T) {
				table, clock := newTable(t)
				if deadline == "idle" {
					table.config.IdleTTL = 2 * time.Second
				} else {
					table.config.AbsoluteTTL = 2 * time.Second
				}
				item, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				grant, err := table.MintTicket(item.ID)
				if err != nil {
					t.Fatal(err)
				}
				var ended atomic.Int32
				table.OnEnd(func(id string) {
					// Revoke takes the same lock even for an already invalidated session.
					table.Revoke(id)
					if id != item.ID || table.Allowed(id) {
						t.Error("callback before invalidation")
					}
					ended.Add(1)
				})
				delayTimers(clock, 2*time.Second)
				done := make(chan struct{})
				go func() {
					defer close(done)
					switch operation {
					case "Allowed":
						if table.Allowed(item.ID) {
							t.Error("expired session allowed")
						}
					case "Get":
						if _, ok := table.Get(item.ID); ok {
							t.Error("expired session returned")
						}
					case "Touch":
						if table.Touch(item.ID) {
							t.Error("expired session refreshed")
						}
					case "MintTicket":
						if _, err := table.MintTicket(item.ID); err == nil {
							t.Error("expired session minted ticket")
						}
					case "UseTicket":
						if table.UseTicket(item.ID, grant) {
							t.Error("expired session used ticket")
						}
					}
				}()
				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Fatal("reentrant OnEnd deadlocked")
				}
				clock.Advance(time.Minute)
				if ended.Load() != 1 {
					t.Fatal("end callback missing or repeated")
				}
			})
		}
	}
}

// -race must catch Get exporting *entry and copying Session after with returns:
// Touch updates the same LastUsed while readers repeatedly request snapshots.
func TestGetTouchOverlap(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	var workers sync.WaitGroup
	for range 4 {
		workers.Add(2)
		go func() {
			defer workers.Done()
			<-start
			for range 2000 {
				snapshot, ok := table.Get(item.ID)
				if !ok || snapshot.ID != item.ID {
					t.Error("live snapshot missing")
					return
				}
			}
		}()
		go func() {
			defer workers.Done()
			<-start
			for range 2000 {
				delayTimers(clock, time.Millisecond)
				if !table.Touch(item.ID) {
					t.Error("live input refused")
					return
				}
			}
		}()
	}
	close(start)
	done := make(chan struct{})
	go func() { workers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Get/Touch workers hung")
	}
	table.Kill()
}

type auditKindPause struct {
	pause *tablePause
	kind  string
}

func (sink auditKindPause) Write(data []byte) (int, error) {
	var event struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(data, &event); err != nil {
		return 0, err
	}
	if event.Kind == sink.kind {
		sink.pause.wait()
	}
	return len(data), nil
}

// Audit writes belong to the transaction. Pause the sink itself, then make a
// Kill contender prove it is waiting on Table.with, rather than audit's mutex.
func TestIssuanceAuditStaysInsideWith(t *testing.T) {
	for _, operation := range []string{"Create", "Rotate", "MintTicket", "UseTicket"} {
		t.Run(operation, func(t *testing.T) {
			table, clock := newTable(t)
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			grant, err := table.MintTicket(item.ID)
			if err != nil {
				t.Fatal(err)
			}
			pause := newTablePause()
			defer pause.unblock()
			kind := map[string]string{"Create": "session_created", "Rotate": "session_rotated", "MintTicket": "ticket_minted", "UseTicket": "ticket_used"}[operation]
			log, err := audit.New(auditKindPause{pause, kind}, clock.Now, bytes.NewReader(bytes.Repeat([]byte{9}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			table.config.Audit = log
			pause.armed.Store(true)
			done := make(chan struct{})
			go func() {
				defer close(done)
				switch operation {
				case "Create":
					_, _ = table.Create("device-2")
				case "Rotate":
					_, _ = table.Rotate(item.ID, StepUpRotation)
				case "MintTicket":
					_, _ = table.MintTicket(item.ID)
				case "UseTicket":
					_ = table.UseTicket(item.ID, grant)
				}
			}()
			waitForSignal(t, pause.entered)
			assertTableLocked(t, table)
			killed := make(chan struct{})
			go func() { table.Kill(); close(killed) }()
			assertContenderBlocked(t, "Kill", killed)
			pause.unblock()
			waitForSignal(t, done)
			waitForSignal(t, killed)
			if table.Allowed(item.ID) {
				t.Fatal("kill failed after audit completed")
			}
		})
	}
}
