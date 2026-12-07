package session

import (
	"bytes"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

type panicAuditWriter struct{}

func (panicAuditWriter) Write([]byte) (int, error) { panic("injected audit failure") }

type panicStopTimer struct{}

func (panicStopTimer) Stop() bool { panic("injected Stop failure") }

type panicRandomReader struct{}

func (panicRandomReader) Read([]byte) (int, error) { panic("injected Random failure") }

// Stop may panic while dropping a ticket or stopping the session timer. Both
// happen after deletion, so neither may prevent the end notification.
func TestEndNotificationSurvivesStopPanic(t *testing.T) {
	for _, operation := range []string{"Kill", "Revoke", "RevokeDevice", "Rotate"} {
		for _, resource := range []string{"session", "ticket"} {
			t.Run(operation+"/"+resource, func(t *testing.T) {
				table, _ := newTable(t)
				item, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				grant, err := table.MintTicket(item.ID)
				if err != nil {
					t.Fatal(err)
				}
				table.with(func(s *tableState) {
					if resource == "session" {
						s.sessions[item.ID].timer = panicStopTimer{}
					} else {
						s.tickets[grant].timer = panicStopTimer{}
					}
				})
				checkPanicOutcome(t, table, item, operation, "injected Stop failure", false, 1)
			})
		}
	}
}

// Entropy is read before invalidation; AfterFunc runs after it. These different
// expectations catch moving the notification or forgetting deferred finish.
func TestRotateNotificationAcrossPanickingSeams(t *testing.T) {
	for _, seam := range []string{"Random", "AfterFunc"} {
		t.Run(seam, func(t *testing.T) {
			table, _ := newTable(t)
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			if seam == "Random" {
				table.config.Random = panicRandomReader{}
				checkPanicOutcome(t, table, item, "Rotate", "injected Random failure", true, 0)
			} else {
				table.config.AfterFunc = func(time.Duration, func()) Timer { panic("injected AfterFunc failure") }
				checkPanicOutcome(t, table, item, "Rotate", "injected AfterFunc failure", false, 1)
			}
		})
	}
}

func checkPanicOutcome(t *testing.T, table *Table, item Session, operation, wantPanic string, wantAllowed bool, wantEnds int32) {
	t.Helper()
	var notifications atomic.Int32
	table.OnEnd(func(id string) {
		if id != item.ID {
			t.Error("unexpected end notification")
		}
		notifications.Add(1)
	})
	recovered := make(chan any, 1)
	go func() {
		defer func() { recovered <- recover() }()
		switch operation {
		case "Kill":
			table.Kill()
		case "Revoke":
			table.Revoke(item.ID)
		case "RevokeDevice":
			table.RevokeDevice(item.DeviceID)
		case "Rotate":
			_, _ = table.Rotate(item.ID, PairingRotation)
		}
	}()
	select {
	case value := <-recovered:
		if value != wantPanic {
			t.Fatalf("panic=%v, want %s", value, wantPanic)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("operation hung during seam panic")
	}
	checked := make(chan [2]bool, 1)
	go func() { checked <- [2]bool{table.Allowed(item.ID), table.Allowed(item.ID)} }()
	select {
	case allowed := <-checked:
		if allowed != [2]bool{wantAllowed, wantAllowed} {
			t.Errorf("post-panic validity=%v, want %v twice", allowed, wantAllowed)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("table lock not released after seam panic")
	}
	if got := notifications.Load(); got != wantEnds {
		t.Errorf("OnEnd notifications=%d, want %d", got, wantEnds)
	}
}

// An audit panic after invalidation must not lose the socket-close notification.
// Recover in the caller, then check public behaviour without taking the mutex
// directly: a leaked lock must fail the watchdog rather than hang the package.
func TestEndNotificationSurvivesAuditPanic(t *testing.T) {
	for _, operation := range []string{"Kill", "Revoke", "RevokeDevice", "Rotate"} {
		t.Run(operation, func(t *testing.T) {
			table, clock := newTable(t)
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			var notifications atomic.Int32
			table.OnEnd(func(id string) {
				if id != item.ID {
					t.Error("unexpected end notification")
				}
				notifications.Add(1)
			})
			log, err := audit.New(panicAuditWriter{}, clock.Now, bytes.NewReader(make([]byte, 32)))
			if err != nil {
				t.Fatal(err)
			}
			table.config.Audit = log
			recovered := make(chan any, 1)
			go func() {
				defer func() { recovered <- recover() }()
				switch operation {
				case "Kill":
					table.Kill()
				case "Revoke":
					table.Revoke(item.ID)
				case "RevokeDevice":
					table.RevokeDevice(item.DeviceID)
				case "Rotate":
					_, _ = table.Rotate(item.ID, PairingRotation)
				}
			}()
			select {
			case value := <-recovered:
				if value != "injected audit failure" {
					t.Fatal("operation did not propagate the injected audit panic")
				}
			case <-time.After(10 * time.Second):
				t.Fatal("operation hung during audit panic")
			}
			checked := make(chan bool, 1)
			go func() { checked <- table.Allowed(item.ID) || table.Allowed(item.ID) }()
			select {
			case allowed := <-checked:
				if allowed {
					t.Error("session survived invalidation before audit panic")
				}
			case <-time.After(10 * time.Second):
				t.Fatal("table lock not released after audit panic")
			}
			if got := notifications.Load(); got != 1 {
				t.Errorf("OnEnd notifications=%d, want 1", got)
			}
		})
	}
}

// Lazy expiry and timer expiry have the same notification contract as explicit
// revocation. Keep timers pending so the selected wrapper discovers expiry;
// the timer case invokes only the captured session callback, not ticket timers.
func TestExpiryNotificationSurvivesSeamPanic(t *testing.T) {
	for _, operation := range []string{"Allowed", "Touch", "Get", "MintTicket", "UseTicket", "Timer"} {
		for _, seam := range []string{"audit", "session-stop", "ticket-stop"} {
			t.Run(operation+"/"+seam, func(t *testing.T) {
				table, clock := newTable(t)
				item, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				grant, err := table.MintTicket(item.ID)
				if err != nil {
					t.Fatal(err)
				}
				// UseTicket consumes its own grant before discovering expiry.
				// A second grant exercises Stop after the session is deleted.
				pending, err := table.MintTicket(item.ID)
				if err != nil {
					t.Fatal(err)
				}
				wantPanic := "injected Stop failure"
				if seam == "audit" {
					log, err := audit.New(panicAuditWriter{}, clock.Now, bytes.NewReader(make([]byte, 32)))
					if err != nil {
						t.Fatal(err)
					}
					table.config.Audit = log
					wantPanic = "injected audit failure"
				} else {
					table.with(func(s *tableState) {
						if seam == "session-stop" {
							s.sessions[item.ID].timer = panicStopTimer{}
						} else {
							s.tickets[pending].timer = panicStopTimer{}
						}
					})
				}
				var notifications atomic.Int32
				table.OnEnd(func(id string) {
					if id != item.ID || table.Allowed(id) {
						t.Error("expiry callback did not observe invalidation")
					}
					notifications.Add(1)
				})
				clock.mu.Lock()
				clock.now = clock.now.Add(11 * time.Minute)
				expireSession := clock.timers[0].call
				clock.mu.Unlock()
				recovered := make(chan any, 1)
				go func() {
					defer func() { recovered <- recover() }()
					switch operation {
					case "Allowed":
						table.Allowed(item.ID)
					case "Touch":
						table.Touch(item.ID)
					case "Get":
						table.Get(item.ID)
					case "MintTicket":
						table.MintTicket(item.ID)
					case "UseTicket":
						table.UseTicket(item.ID, grant)
					case "Timer":
						expireSession()
					}
				}()
				select {
				case value := <-recovered:
					if value != wantPanic {
						t.Fatalf("panic=%v, want %s", value, wantPanic)
					}
				case <-time.After(10 * time.Second):
					t.Fatal("expiry or reentrant notification hung during seam panic")
				}
				checked := make(chan bool, 1)
				go func() { checked <- table.Allowed(item.ID) || table.Touch(item.ID) }()
				select {
				case allowed := <-checked:
					if allowed {
						t.Error("expired session survived seam panic")
					}
				case <-time.After(10 * time.Second):
					t.Fatal("table lock not released after expiry panic")
				}
				if got := notifications.Load(); got != 1 {
					t.Errorf("OnEnd notifications=%d, want 1", got)
				}
			})
		}
	}
}
