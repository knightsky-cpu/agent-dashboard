package session

import (
	"go/ast"
	"go/parser"
	"go/token"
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
			if table.sessions[item.ID] == nil || !clock.Now().Before(table.tickets[grant].expires) || ended != 0 {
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
			if ended != 1 || len(table.tickets) != 0 {
				t.Fatalf("callbacks=%d tickets=%d", ended, len(table.tickets))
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
			if len(table.tickets) != 0 {
				t.Fatalf("session ended with %d tickets retained", len(table.tickets))
			}
		})
	}
}

func TestBootstrapTimerCleansStateWithoutPresentation(t *testing.T) {
	table, clock := newTable(t)
	if _, err := table.NewBootstrap(); err != nil {
		t.Fatal(err)
	}
	first := table.bootstrap
	clock.Advance(30 * time.Second)
	if _, err := table.NewBootstrap(); err != nil {
		t.Fatal(err)
	}
	replacement := table.bootstrap
	// Even an already-dispatched stale callback cannot delete the replacement.
	first.timer.(*fakeTimer).call()
	if table.bootstrap != replacement {
		t.Fatal("stale timer deleted replacement")
	}
	clock.Advance(30 * time.Second)
	if table.bootstrap == nil {
		t.Fatal("bootstrap expired early")
	}
	clock.Advance(30 * time.Second)
	if table.bootstrap != nil {
		t.Fatal("TTL timer retained expired bootstrap state")
	}
}

func TestRearmingStopsPreviousTimer(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	old := table.sessions[item.ID].timer.(*fakeTimer)
	clock.Advance(time.Minute)
	if !table.Touch(item.ID) {
		t.Fatal("input refused")
	}
	if !old.stopped {
		t.Fatal("rearming left previous timer active")
	}
	current := table.sessions[item.ID].timer.(*fakeTimer)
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

// Timing tests cannot prove the absence of an early input-length/value check.
// Inspect comparisons before ConstantTimeCompare, supplementing the existing
// fixed-width digest test without adding a production comparison seam.
func TestBootstrapHasNoInputComparisonBeforeConstantTime(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "session.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "UseBootstrap" {
			continue
		}
		var constantTime token.Pos
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if ok && isIdent(sel.X, "subtle") && sel.Sel.Name == "ConstantTimeCompare" {
				constantTime = call.Pos()
			}
			return true
		})
		if constantTime == token.NoPos {
			t.Fatal("no constant-time comparison")
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			binary, ok := n.(*ast.BinaryExpr)
			if !ok || binary.Pos() >= constantTime {
				return true
			}
			inputDependent := false
			ast.Inspect(binary, func(n ast.Node) bool {
				if ident, ok := n.(*ast.Ident); ok && (ident.Name == "value" || ident.Name == "digest") {
					inputDependent = true
				}
				return true
			})
			if inputDependent {
				t.Error("input compared before constant-time digest comparison")
			}
			return true
		})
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
