package session

import (
	"bytes"
	"testing"
	"time"
)

func delayTimers(clock *fakeClock, d time.Duration) {
	clock.mu.Lock()
	clock.now = clock.now.Add(d)
	clock.mu.Unlock()
}

// Removing UseTicket's live-session guard must fail while the ticket itself is
// still live and the session timer has not yet been dispatched.
func TestLiveTicketRefusedAfterSessionDeadlineBeforeTimer(t *testing.T) {
	for _, deadline := range []string{"absolute", "idle"} {
		t.Run(deadline, func(t *testing.T) {
			table, clock := newTable(t)
			if deadline == "absolute" {
				table.config.AbsoluteTTL = 2 * time.Second
			} else {
				table.config.IdleTTL = 2 * time.Second
			}
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			grant, err := table.MintTicket(item.ID)
			if err != nil {
				t.Fatal(err)
			}
			ended := 0
			table.OnEnd(func(string) { ended++ })
			delayTimers(clock, 2*time.Second)
			if table.state.sessions[item.ID] == nil || !clock.Now().Before(table.state.tickets[grant].expires) || ended != 0 {
				t.Fatal("test requires a live ticket and an undispatched session timer")
			}
			used := func() (accepted bool) {
				defer func() {
					if recover() != nil {
						t.Error("UseTicket panicked instead of refusing expired session")
					}
				}()
				return table.UseTicket(item.ID, grant)
			}()
			if used {
				t.Fatal("expired session used live ticket")
			}
			if ended != 1 || len(table.state.tickets) != 0 {
				t.Fatalf("callbacks=%d tickets=%d", ended, len(table.state.tickets))
			}
		})
	}
}

// Ticket acquisition and automatic reconnect are not user input. Each test
// catches one ticket operation refreshing LastUsed or rearming idle expiry.
func TestTicketOperationsDoNotRefreshIdleDeadline(t *testing.T) {
	for _, operation := range []string{"mint", "use"} {
		t.Run(operation, func(t *testing.T) {
			table, clock := newTable(t)
			table.config.IdleTTL = 8 * time.Second
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			grant := ""
			if operation == "use" {
				grant, err = table.MintTicket(item.ID)
				if err != nil {
					t.Fatal(err)
				}
			}
			ended := 0
			table.OnEnd(func(string) { ended++ })
			clock.Advance(4 * time.Second)
			if operation == "mint" {
				if _, err = table.MintTicket(item.ID); err != nil {
					t.Fatal(err)
				}
			} else if !table.UseTicket(item.ID, grant) {
				t.Fatal("live ticket refused")
			}
			current, ok := table.Get(item.ID)
			if !ok || current.LastUsed != item.LastUsed {
				t.Error("ticket operation refreshed LastUsed without client input")
			}
			clock.Advance(4 * time.Second)
			if ended != 1 || table.Allowed(item.ID) {
				t.Fatalf("ticket operation extended idle life: callbacks=%d", ended)
			}
		})
	}
}

func TestSessionEndImmediatelyClearsTickets(t *testing.T) {
	for _, end := range []string{"revoke", "device", "rotate", "kill", "idle", "absolute"} {
		t.Run(end, func(t *testing.T) {
			table, clock := newTable(t)
			table.config.IdleTTL = 2 * time.Second
			table.config.AbsoluteTTL = 3 * time.Second
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			for range 3 {
				if _, err := table.MintTicket(item.ID); err != nil {
					t.Fatal(err)
				}
			}
			switch end {
			case "revoke":
				table.Revoke(item.ID)
			case "device":
				table.RevokeDevice(item.DeviceID)
			case "rotate":
				if _, err := table.Rotate(item.ID, StepUpRotation); err != nil {
					t.Fatal(err)
				}
			case "kill":
				table.Kill()
			case "idle":
				clock.Advance(2 * time.Second)
			case "absolute":
				clock.Advance(time.Second)
				table.Touch(item.ID)
				clock.Advance(time.Second)
				table.Touch(item.ID)
				clock.Advance(time.Second)
			}
			// Inspect before UseTicket can remove stale entries itself.
			if len(table.state.tickets) != 0 {
				t.Fatalf("session ended with %d tickets retained", len(table.state.tickets))
			}
		})
	}
}

func TestBootstrapTimerCleansStateWithoutPresentation(t *testing.T) {
	table, clock := newTable(t)
	if _, err := table.NewBootstrap(); err != nil {
		t.Fatal(err)
	}
	first := table.state.bootstrap
	clock.Advance(30 * time.Second)
	if _, err := table.NewBootstrap(); err != nil {
		t.Fatal(err)
	}
	replacement := table.state.bootstrap
	// Even an already-dispatched stale callback cannot delete the replacement.
	first.timer.(*fakeTimer).call()
	if table.state.bootstrap != replacement {
		t.Fatal("stale timer deleted replacement")
	}
	clock.Advance(30 * time.Second)
	if table.state.bootstrap == nil {
		t.Fatal("bootstrap expired early")
	}
	clock.Advance(30 * time.Second)
	if table.state.bootstrap != nil {
		t.Fatal("TTL timer retained expired bootstrap state")
	}
}

func TestRearmingStopsPreviousTimer(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	old := table.state.sessions[item.ID].timer.(*fakeTimer)
	clock.Advance(time.Minute)
	if !table.Touch(item.ID) {
		t.Fatal("input refused")
	}
	if !old.stopped {
		t.Fatal("rearming left previous timer active")
	}
	current := table.state.sessions[item.ID].timer.(*fakeTimer)
	if current == old || current.stopped {
		t.Fatal("no active replacement timer")
	}
}

func TestReadOnlyChecksDoNotCopyCallbacks(t *testing.T) {
	table, _ := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	for range 128 {
		table.OnEnd(func(string) { t.Error("unexpected end callback") })
	}
	allocations := testing.AllocsPerRun(100, func() {
		if !table.Allowed(item.ID) {
			t.Fatal("live session refused")
		}
	})
	if allocations != 0 {
		t.Fatalf("read-only check allocated callback copy: %g allocations", allocations)
	}
}

func TestSessionConfigurationValidationBranches(t *testing.T) {
	for name, alter := range map[string]func(*Config){
		"absolute": func(c *Config) { c.AbsoluteTTL = 0 }, "idle": func(c *Config) { c.IdleTTL = 0 },
		"ticket_zero": func(c *Config) { c.TicketTTL = 0 }, "ticket_max": func(c *Config) { c.TicketTTL = time.Minute + time.Nanosecond },
		"bootstrap_zero": func(c *Config) { c.BootstrapTTL = 0 }, "bootstrap_max": func(c *Config) { c.BootstrapTTL = 10*time.Minute + time.Nanosecond },
		"attempts_zero": func(c *Config) { c.BootstrapAttempts = 0 }, "attempts_max": func(c *Config) { c.BootstrapAttempts = 11 },
		"now_only": func(c *Config) { c.Now = time.Now }, "timer_only": func(c *Config) { c.AfterFunc = func(time.Duration, func()) Timer { return nil } },
	} {
		t.Run(name, func(t *testing.T) {
			config := Config{AbsoluteTTL: time.Hour, IdleTTL: time.Minute, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3}
			alter(&config)
			if _, err := New(config); err == nil {
				t.Fatal("invalid configuration accepted")
			}
		})
	}
	// Limits are inclusive; tightening either maximum must also be caught.
	config := Config{AbsoluteTTL: time.Hour, IdleTTL: time.Minute, TicketTTL: time.Minute, BootstrapTTL: 10 * time.Minute, BootstrapAttempts: 10}
	if _, err := New(config); err != nil {
		t.Fatal("inclusive maxima refused", err)
	}
}

// Each operation is the first observer after a deadline, with the timer still
// pending. A map-only lookup would wrongly accept the expired session.
func TestSessionOperationsRefuseExpiredBeforeTimer(t *testing.T) {
	for _, operation := range []string{"Allowed", "RotateStepUp", "RotatePairing", "MintTicket", "Touch", "Get"} {
		for _, deadline := range []string{"idle", "absolute"} {
			t.Run(operation+"/"+deadline, func(t *testing.T) {
				table, clock := newTable(t)
				item, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				ended := 0
				table.OnEnd(func(id string) {
					ended++
					if id != item.ID || table.state.sessions[id] != nil {
						t.Error("callback before expired session invalidation")
					}
				})
				if deadline == "absolute" {
					for range 11 {
						clock.Advance(5 * time.Minute)
						if !table.Touch(item.ID) {
							t.Fatal("input refused before absolute deadline")
						}
					}
					delayTimers(clock, 5*time.Minute)
					if !clock.Now().Before(table.state.sessions[item.ID].LastUsed.Add(table.config.IdleTTL)) {
						t.Fatal("absolute case also crossed idle deadline")
					}
				} else {
					delayTimers(clock, 10*time.Minute)
				}
				if table.state.sessions[item.ID] == nil || table.state.sessions[item.ID].timer.(*fakeTimer).stopped || ended != 0 {
					t.Fatal("test requires pending session timer")
				}
				switch operation {
				case "Allowed":
					if table.Allowed(item.ID) {
						t.Error("Allowed accepted expired session")
					}
				case "RotateStepUp", "RotatePairing":
					reason := StepUpRotation
					if operation == "RotatePairing" {
						reason = PairingRotation
					}
					if next, err := table.Rotate(item.ID, reason); err == nil || next.ID != "" {
						t.Error("Rotate revived expired session")
					}
				case "MintTicket":
					if grant, err := table.MintTicket(item.ID); err == nil || grant != "" {
						t.Error("MintTicket accepted expired session")
					}
				case "Touch":
					if table.Touch(item.ID) {
						t.Error("Touch revived expired session")
					}
				case "Get":
					if got, ok := table.Get(item.ID); ok || got.ID != "" {
						t.Error("Get accepted expired session")
					}
				}
				if ended != 1 || len(table.state.sessions) != 0 || len(table.state.tickets) != 0 {
					t.Fatalf("callbacks=%d sessions=%d tickets=%d", ended, len(table.state.sessions), len(table.state.tickets))
				}
				// A late callback or repeated check must not notify twice.
				clock.Advance(time.Minute)
				if table.Allowed(item.ID) || ended != 1 {
					t.Fatalf("session revived or duplicate callback: %d", ended)
				}
			})
		}
	}
}

func TestTicketRefusedAtExactExpiryBeforeTimer(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	grant, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	delayTimers(clock, 10*time.Second)
	if table.state.tickets[grant] == nil || table.state.tickets[grant].timer.(*fakeTimer).stopped {
		t.Fatal("test requires pending ticket timer")
	}
	if table.UseTicket(item.ID, grant) {
		t.Fatal("ticket accepted at exact expiry")
	}
	if len(table.state.tickets) != 0 || !table.Allowed(item.ID) {
		t.Fatal("expired ticket retained or live session ended")
	}
}

func TestSessionEndPreservesOtherSessionsTicketsAndStopsTimers(t *testing.T) {
	table, _ := newTable(t)
	first, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	second, err := table.Create("device-2")
	if err != nil {
		t.Fatal(err)
	}
	firstGrant, err := table.MintTicket(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	secondGrant, err := table.MintTicket(second.ID)
	if err != nil {
		t.Fatal(err)
	}
	sessionTimer := table.state.sessions[first.ID].timer.(*fakeTimer)
	ticketTimer := table.state.tickets[firstGrant].timer.(*fakeTimer)
	table.Revoke(first.ID)
	if !sessionTimer.stopped || !ticketTimer.stopped {
		t.Fatal("session end left timers armed")
	}
	if len(table.state.tickets) != 1 || table.state.tickets[firstGrant] != nil || table.state.tickets[secondGrant] == nil {
		t.Fatal("session end removed wrong tickets")
	}
	if !table.UseTicket(second.ID, secondGrant) {
		t.Fatal("unrelated ticket invalidated")
	}
}

func TestDroppingGrantsStopsTimers(t *testing.T) {
	for _, drop := range []string{"ticket_use", "bootstrap_use", "bootstrap_replace", "bootstrap_lockout", "bootstrap_kill"} {
		t.Run(drop, func(t *testing.T) {
			table, _ := newTable(t)
			var timer *fakeTimer
			if drop == "ticket_use" {
				item, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				grant, err := table.MintTicket(item.ID)
				if err != nil {
					t.Fatal(err)
				}
				timer = table.state.tickets[grant].timer.(*fakeTimer)
				if !table.UseTicket(item.ID, grant) {
					t.Fatal("live ticket refused")
				}
			} else {
				code, err := table.NewBootstrap()
				if err != nil {
					t.Fatal(err)
				}
				timer = table.state.bootstrap.timer.(*fakeTimer)
				switch drop {
				case "bootstrap_use":
					if !table.UseBootstrap(code) {
						t.Fatal("live code refused")
					}
				case "bootstrap_replace":
					if _, err := table.NewBootstrap(); err != nil {
						t.Fatal(err)
					}
				case "bootstrap_lockout":
					for range 3 {
						if table.UseBootstrap("wrong") {
							t.Fatal("wrong code accepted")
						}
					}
				case "bootstrap_kill":
					table.Kill()
				}
			}
			if !timer.stopped {
				t.Fatal("dropped grant left timer armed")
			}
		})
	}
}

// Deliberately repeated entropy blocks exercise cross-kind collision guards.
func TestTokenCollisionAcrossKinds(t *testing.T) {
	for _, occupied := range []string{"ticket", "bootstrap"} {
		t.Run(occupied, func(t *testing.T) {
			table, _ := newTable(t)
			var blocks []byte
			for _, value := range []byte{1, 2, 3, 3, 4} {
				blocks = append(blocks, bytes.Repeat([]byte{value}, 32)...)
			}
			table.config.Random = bytes.NewReader(blocks)
			first, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			second, err := table.Create("device-2")
			if err != nil {
				t.Fatal(err)
			}
			if occupied == "ticket" {
				one, err := table.MintTicket(first.ID)
				if err != nil {
					t.Fatal(err)
				}
				two, err := table.MintTicket(second.ID)
				if err != nil {
					t.Fatal(err)
				}
				if one == two || !table.UseTicket(first.ID, one) || !table.UseTicket(second.ID, two) {
					t.Fatal("ticket collision rebound live grant")
				}
			} else {
				code, err := table.NewBootstrap()
				if err != nil {
					t.Fatal(err)
				}
				item, err := table.Create("device-3")
				if err != nil {
					t.Fatal(err)
				}
				if item.ID == code || !table.UseBootstrap(code) || !table.Allowed(item.ID) {
					t.Fatal("session collision reused live bootstrap code")
				}
			}
		})
	}
}
