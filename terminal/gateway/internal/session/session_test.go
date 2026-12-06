package session

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeTimer struct {
	stopped bool
	at      time.Time
	call    func()
	clock   *fakeClock
}

func (t *fakeTimer) Stop() bool {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	was := !t.stopped
	t.stopped = true
	return was
}

type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeTimer
}

func (c *fakeClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *fakeClock) AfterFunc(d time.Duration, f func()) Timer {
	c.mu.Lock()
	defer c.mu.Unlock()
	timer := &fakeTimer{at: c.now.Add(d), call: f, clock: c}
	c.timers = append(c.timers, timer)
	return timer
}
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	var due []func()
	for _, timer := range c.timers {
		if !timer.stopped && !timer.at.After(c.now) {
			timer.stopped = true
			due = append(due, timer.call)
		}
	}
	c.mu.Unlock()
	for _, call := range due {
		call()
	}
}

// counterReader is deliberately deterministic, private to each test, and never a real reading.
type counterReader struct{ value uint64 }

func (r *counterReader) Read(p []byte) (int, error) {
	r.value++
	var count [8]byte
	binary.BigEndian.PutUint64(count[:], r.value)
	digest := sha256.Sum256(count[:])
	for i := range p {
		p[i] = digest[i%len(digest)]
	}
	return len(p), nil
}
func newTable(t *testing.T) (*Table, *fakeClock) {
	t.Helper()
	clock := &fakeClock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	table, err := New(Config{AbsoluteTTL: time.Hour, IdleTTL: 10 * time.Minute, TicketTTL: 10 * time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3, Now: clock.Now, AfterFunc: clock.AfterFunc, Random: &counterReader{}})
	if err != nil {
		t.Fatal(err)
	}
	return table, clock
}

// Repeated output-side validity checks must not become client activity.
func TestAllowedDoesNotRefreshIdleDeadline(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	ended := 0
	table.OnEnd(func(id string) {
		ended++
		if id != item.ID || table.Allowed(id) {
			t.Error("expiry callback before invalidation")
		}
	})
	for range 9 {
		clock.Advance(time.Minute)
		if !table.Allowed(item.ID) {
			t.Fatal("session expired before idle deadline")
		}
		current, ok := table.Get(item.ID)
		if !ok || current.LastUsed != item.LastUsed {
			t.Fatal("Allowed refreshed LastUsed without client input")
		}
	}
	clock.Advance(time.Minute)
	if table.Allowed(item.ID) || ended != 1 {
		t.Fatalf("output kept idle session alive; callbacks=%d", ended)
	}
}

func TestTouchRefreshesIdleDeadline(t *testing.T) {
	table, clock := newTable(t)
	activity, ok := any(table).(interface{ Touch(string) bool })
	if !ok {
		t.Fatal("session table has no input-only Touch method")
	}
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	ended := 0
	table.OnEnd(func(string) { ended++ })
	clock.Advance(9 * time.Minute)
	if !activity.Touch(item.ID) {
		t.Fatal("client input rejected on live session")
	}
	current, ok := table.Get(item.ID)
	if !ok || current.LastUsed != clock.Now() || current.Created != item.Created {
		t.Fatal("Touch did not refresh only LastUsed")
	}
	clock.Advance(9 * time.Minute)
	if !table.Allowed(item.ID) || ended != 0 {
		t.Fatal("input did not extend the idle deadline")
	}
	clock.Advance(time.Minute)
	if activity.Touch(item.ID) || table.Allowed(item.ID) || ended != 1 {
		t.Fatal("Touch revived expired session")
	}
}

func TestTouchRejectsUnavailableSessions(t *testing.T) {
	for _, action := range []string{"missing", "idle", "absolute", "rotate", "revoke", "device", "kill", "cleared_kill"} {
		t.Run(action, func(t *testing.T) {
			table, clock := newTable(t)
			activity, ok := any(table).(interface{ Touch(string) bool })
			if !ok {
				t.Fatal("session table has no input-only Touch method")
			}
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			id := item.ID
			ended := 0
			table.OnEnd(func(string) { ended++ })
			switch action {
			case "missing":
				id = "missing"
			case "idle", "absolute":
				// Delayed timers cannot let Touch revive an expired session.
				clock.mu.Lock()
				if action == "idle" {
					clock.now = clock.now.Add(10 * time.Minute)
				} else {
					clock.now = clock.now.Add(time.Hour)
				}
				clock.mu.Unlock()
			case "rotate":
				if _, err := table.Rotate(id, StepUpRotation); err != nil {
					t.Fatal(err)
				}
			case "revoke":
				table.Revoke(id)
			case "device":
				table.RevokeDevice(item.DeviceID)
			case "kill", "cleared_kill":
				table.Kill()
				if action == "cleared_kill" {
					table.ClearKill()
				}
			}
			if activity.Touch(id) || table.Allowed(id) {
				t.Fatal("Touch accepted unavailable session")
			}
			wantEnded := 1
			if action == "missing" {
				wantEnded = 0
			}
			if ended != wantEnded {
				t.Fatalf("end callbacks=%d, want=%d", ended, wantEnded)
			}
		})
	}
}

// Client-supplied IDs or missing timestamps would break the first authorised use.
func TestServerMintedSessionAndTimes(t *testing.T) {
	table, clock := newTable(t)
	first, err := table.Create("device-1")
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	second, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(first.ID)
	if err != nil || len(raw) < 16 || first.ID == second.ID {
		t.Fatal("IDs not unique unguessable tokens")
	}
	if first.DeviceID != "device-1" || first.Created != clock.Now() || first.LastUsed != clock.Now() || !first.StepUp.IsZero() {
		t.Fatalf("snapshot=%+v", first)
	}
	clock.Advance(time.Minute)
	if !table.Touch(first.ID) || table.Allowed("client-chosen") {
		t.Fatal("validity check")
	}
	current, ok := table.Get(first.ID)
	if !ok || current.LastUsed != clock.Now() || current.Created != first.Created {
		t.Fatalf("activity=%+v", current)
	}
}

func TestIdleExpiryFiresCallbackWithoutTraffic(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	var ended []string
	table.OnEnd(func(id string) {
		if table.Allowed(id) {
			t.Error("callback before invalidation")
		}
		ended = append(ended, id)
	})
	clock.Advance(9 * time.Minute)
	if !table.Touch(item.ID) {
		t.Fatal("expired before idle limit")
	}
	clock.Advance(9 * time.Minute)
	if len(ended) != 0 {
		t.Fatal("idle timer not refreshed by activity")
	}
	clock.Advance(time.Minute)
	if len(ended) != 1 || ended[0] != item.ID || table.Allowed(item.ID) {
		t.Fatalf("idle expiry callbacks=%v", ended)
	}
	clock.Advance(time.Hour)
	if len(ended) != 1 {
		t.Fatal("duplicate expiry callback")
	}
}

func TestAbsoluteExpiryCannotBeExtended(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	ended := 0
	table.OnEnd(func(string) { ended++ })
	for range 11 {
		clock.Advance(5 * time.Minute)
		if !table.Touch(item.ID) {
			t.Fatal("early expiry")
		}
	}
	clock.Advance(5 * time.Minute)
	if table.Allowed(item.ID) || ended != 1 {
		t.Fatalf("absolute expiry callbacks=%d", ended)
	}
}

func TestEntropyErrorsAndCollisionFailClosed(t *testing.T) {
	clock := &fakeClock{now: time.Now()}
	config := Config{AbsoluteTTL: time.Hour, IdleTTL: time.Minute, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3, Now: clock.Now, AfterFunc: clock.AfterFunc, Random: bytes.NewReader(nil)}
	table, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := table.Create("device-1"); err == nil {
		t.Fatal("entropy failure minted a session")
	}
	config.Random = bytes.NewReader(bytes.Repeat([]byte{1}, 32*10))
	table, err = New(config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := table.Create("device-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := table.Create("device-1"); err == nil {
		t.Fatal("collision replaced an active session")
	}
}

var _ io.Reader = (*counterReader)(nil)

// Omitting old-ID invalidation would leave an already-open socket authorised.
func TestRotationInvalidatesOldIDAndKeepsAbsoluteDeadline(t *testing.T) {
	table, clock := newTable(t)
	old, _ := table.Create("device-1")
	var ended []string
	table.OnEnd(func(id string) {
		if table.Allowed(id) {
			t.Error("rotation callback before invalidation")
		}
		ended = append(ended, id)
	})
	clock.Advance(time.Minute)
	rotated, err := table.Rotate(old.ID, StepUpRotation)
	if err != nil {
		t.Fatalf("rotate: %v", err)
	}
	if rotated.ID == old.ID || table.Allowed(old.ID) || !table.Allowed(rotated.ID) || len(ended) != 1 || ended[0] != old.ID {
		t.Fatalf("rotation callbacks=%v", ended)
	}
	if rotated.StepUp != clock.Now() || rotated.Created != old.Created || rotated.DeviceID != old.DeviceID {
		t.Fatalf("rotation=%+v", rotated)
	}
	clock.Advance(time.Minute)
	paired, err := table.Rotate(rotated.ID, PairingRotation)
	if err != nil {
		t.Fatal(err)
	}
	if paired.StepUp != rotated.StepUp || table.Allowed(rotated.ID) || !table.Allowed(paired.ID) || len(ended) != 2 {
		t.Fatal("pairing rotation")
	}
	for range 11 {
		clock.Advance(5 * time.Minute)
		if !table.Touch(paired.ID) {
			t.Fatal("early expiry")
		}
	}
	clock.Advance(3 * time.Minute)
	if table.Allowed(paired.ID) || len(ended) != 3 {
		t.Fatal("rotation extended absolute expiry")
	}
}

func TestRevokeOneAndDevice(t *testing.T) {
	table, _ := newTable(t)
	a, _ := table.Create("device-1")
	b, _ := table.Create("device-1")
	c, _ := table.Create("device-2")
	var mu sync.Mutex
	ended := make(map[string]int)
	table.OnEnd(func(id string) {
		if table.Allowed(id) {
			t.Error("revoke callback before invalidation")
		}
		mu.Lock()
		ended[id]++
		mu.Unlock()
	})
	table.Revoke(a.ID)
	table.Revoke(a.ID)
	if table.Allowed(a.ID) || !table.Allowed(b.ID) || !table.Allowed(c.ID) || ended[a.ID] != 1 {
		t.Fatal("single revoke scope")
	}
	table.RevokeDevice("device-1")
	if table.Allowed(b.ID) || !table.Allowed(c.ID) || ended[b.ID] != 1 {
		t.Fatal("device revoke scope")
	}
	table.RevokeDevice("device-1")
	if len(ended) != 2 {
		t.Fatal("duplicate revoke notifications")
	}
}

func TestKillSwitchInvalidatesBeforeAnyCallbackAndRefusesNewSessions(t *testing.T) {
	table, _ := newTable(t)
	a, _ := table.Create("device-1")
	b, _ := table.Create("device-2")
	ended := 0
	table.OnEnd(func(id string) {
		ended++
		if table.Allowed(a.ID) || table.Allowed(b.ID) {
			t.Error("kill callback while another session remains valid")
		}
		if _, err := table.Create("device-3"); err == nil {
			t.Error("kill callback can create session")
		}
	})
	table.Kill()
	if table.Allowed(a.ID) || table.Allowed(b.ID) || ended != 2 {
		t.Fatal("kill not immediate")
	}
	if _, err := table.Create("device-3"); err == nil {
		t.Fatal("kill accepted new session")
	}
	table.Kill()
	if ended != 2 {
		t.Fatal("duplicate kill notifications")
	}
	table.ClearKill()
	fresh, err := table.Create("device-3")
	if err != nil || !table.Allowed(fresh.ID) {
		t.Fatal("kill could not be cleared")
	}
	if table.Allowed(a.ID) || table.Allowed(b.ID) {
		t.Fatal("clear revived dead IDs")
	}
}

func TestInvalidRotationAndEntropyFailurePreserveSession(t *testing.T) {
	table, _ := newTable(t)
	old, _ := table.Create("device-1")
	if _, err := table.Rotate("unknown", StepUpRotation); err == nil {
		t.Fatal("rotated unknown session")
	}
	if _, err := table.Rotate(old.ID, Rotation(255)); err == nil {
		t.Fatal("invalid rotation reason")
	}
	// Entropy injection is replaced under the table lock, matching its ownership.
	table.mu.Lock()
	table.config.Random = bytes.NewReader(nil)
	table.mu.Unlock()
	if _, err := table.Rotate(old.ID, StepUpRotation); err == nil || !table.Allowed(old.ID) {
		t.Fatal("failed rotation killed authorised session")
	}
}

func TestTicketsAreSessionBoundSingleUseAndShortLived(t *testing.T) {
	table, clock := newTable(t)
	first, _ := table.Create("device-1")
	second, _ := table.Create("device-2")
	ticket, err := table.MintTicket(first.ID)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if ticket == first.ID || !table.UseTicket(first.ID, ticket) || table.UseTicket(first.ID, ticket) {
		t.Fatal("ticket not single use")
	}
	ticket, err = table.MintTicket(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if table.UseTicket(second.ID, ticket) || table.UseTicket(first.ID, ticket) {
		t.Fatal("ticket not bound, or failed presentation did not burn it")
	}
	ticket, _ = table.MintTicket(first.ID)
	clock.Advance(10 * time.Second)
	if table.UseTicket(first.ID, ticket) {
		t.Fatal("expired ticket accepted")
	}
	if _, err := table.MintTicket("missing"); err == nil {
		t.Fatal("ticket minted for invalid session")
	}
}

// A fifth unconsumed ticket must fail closed, without retiring live tickets.
func TestOutstandingTicketsCappedPerSession(t *testing.T) {
	table, _ := newTable(t)
	first, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	second, err := table.Create("device-2")
	if err != nil {
		t.Fatal(err)
	}
	var tickets []string
	for range 4 {
		value, err := table.MintTicket(first.ID)
		if err != nil {
			t.Fatal(err)
		}
		tickets = append(tickets, value)
	}
	if value, err := table.MintTicket(first.ID); err == nil || value != "" || len(table.tickets) != 4 {
		t.Fatal("fifth outstanding ticket did not fail closed")
	}
	if _, err := table.MintTicket(second.ID); err != nil {
		t.Fatal("one session exhausted another session's capacity")
	}
	if !table.UseTicket(first.ID, tickets[0]) {
		t.Fatal("cap failure retired an earlier ticket")
	}
	if _, err := table.MintTicket(first.ID); err != nil {
		t.Fatal("consumption did not restore ticket capacity")
	}
	for _, value := range tickets[1:] {
		if !table.UseTicket(first.ID, value) {
			t.Fatal("cap failure retired an earlier ticket")
		}
	}
}

func TestTicketCapSerialisesConcurrentMinting(t *testing.T) {
	table, _ := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	var mu sync.Mutex
	successes := 0
	for range 40 {
		group.Go(func() {
			if _, err := table.MintTicket(item.ID); err == nil {
				mu.Lock()
				successes++
				mu.Unlock()
			}
		})
	}
	group.Wait()
	if successes != 4 || len(table.tickets) != 4 {
		t.Fatalf("concurrent mints=%d resident tickets=%d, want=4", successes, len(table.tickets))
	}
}

func TestMintTicketReclaimsExpiredCapacityWithDelayedTimers(t *testing.T) {
	table, clock := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	for range 4 {
		if _, err := table.MintTicket(item.ID); err != nil {
			t.Fatal(err)
		}
	}
	clock.mu.Lock()
	clock.now = clock.now.Add(10 * time.Second)
	clock.mu.Unlock()
	if _, err := table.MintTicket(item.ID); err != nil {
		t.Fatal("expired tickets still occupy capacity when timers are delayed")
	}
	if len(table.tickets) != 1 {
		t.Fatalf("expired tickets retained at mint: resident=%d, want=1", len(table.tickets))
	}
}

// Use no tickets: the expiry callback itself must remove their map entries.
func TestTicketExpiryRemovesUnusedTickets(t *testing.T) {
	table, clock := newTable(t)
	for _, device := range []string{"device-1", "device-2"} {
		item, err := table.Create(device)
		if err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if _, err := table.MintTicket(item.ID); err != nil {
				t.Fatal(err)
			}
		}
	}
	clock.Advance(9 * time.Second)
	if len(table.tickets) != 4 {
		t.Fatal("tickets removed before expiry")
	}
	clock.Advance(time.Second)
	if len(table.tickets) != 0 {
		t.Fatalf("unused expired tickets retained: resident=%d, want=0", len(table.tickets))
	}
}

func TestSessionEndInvalidatesTicketsBeforeCallbacks(t *testing.T) {
	for _, action := range []string{"revoke", "device", "rotate", "idle", "absolute", "kill"} {
		t.Run(action, func(t *testing.T) {
			table, clock := newTable(t)
			old, _ := table.Create("device-1")
			ticket, err := table.MintTicket(old.ID)
			if err != nil {
				t.Fatal(err)
			}
			ended := 0
			table.OnEnd(func(id string) {
				ended++
				if table.UseTicket(id, ticket) {
					t.Error("callback saw live ticket")
				}
			})
			switch action {
			case "revoke":
				table.Revoke(old.ID)
			case "device":
				table.RevokeDevice(old.DeviceID)
			case "rotate":
				if _, err := table.Rotate(old.ID, StepUpRotation); err != nil {
					t.Fatal(err)
				}
			case "idle":
				clock.Advance(10 * time.Minute)
			case "absolute":
				for range 12 {
					clock.Advance(5 * time.Minute)
					table.Touch(old.ID)
				}
			case "kill":
				table.Kill()
			}
			if table.UseTicket(old.ID, ticket) || ended != 1 {
				t.Fatalf("end callbacks=%d", ended)
			}
		})
	}
}

func TestBootstrapSingleUseReplacementAndExpiry(t *testing.T) {
	table, clock := newTable(t)
	first, err := table.NewBootstrap()
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	second, err := table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	if first == second || table.UseBootstrap(first) || !table.UseBootstrap(second) || table.UseBootstrap(second) {
		t.Fatal("bootstrap replacement or single use")
	}
	code, err := table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	clock.Advance(time.Minute)
	if table.UseBootstrap(code) {
		t.Fatal("expired bootstrap")
	}
}

func TestBootstrapWrongLengthsAndAttemptLockout(t *testing.T) {
	for _, wrong := range []string{"", "short", string(bytes.Repeat([]byte{'x'}, 4096)), "equal-length-but-wrong-bootstrap-code-00000000"} {
		t.Run(wrongName(wrong), func(t *testing.T) {
			table, _ := newTable(t)
			code, err := table.NewBootstrap()
			if err != nil {
				t.Fatal(err)
			}
			if table.UseBootstrap(wrong) || !table.UseBootstrap(code) {
				t.Fatal("mismatch or fixed-width comparison result")
			}
		})
	}
	table, _ := newTable(t)
	code, _ := table.NewBootstrap()
	for range 3 {
		if table.UseBootstrap("wrong") {
			t.Fatal("wrong bootstrap accepted")
		}
	}
	if table.UseBootstrap(code) {
		t.Fatal("attempt limit did not lock out correct code")
	}
	fresh, err := table.NewBootstrap()
	if err != nil || !table.UseBootstrap(fresh) {
		t.Fatal("local re-bootstrap did not reset lockout")
	}
}

// Outcome tests cannot distinguish == from a constant-time comparison. This
// security invariant checks the actual comparison expression in UseBootstrap;
// the mutation check replaces it with string equality and must fail this test.
func TestBootstrapComparisonUsesConstantTimeDigests(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "session.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	subtleImport := false
	for _, spec := range file.Imports {
		if spec.Path.Value == `"crypto/subtle"` && spec.Name == nil {
			subtleImport = true
		}
	}
	if !subtleImport {
		t.Fatal("bootstrap comparison must use crypto/subtle")
	}
	hashedInput, comparedDigests := false, false
	for _, declaration := range file.Decls {
		function, ok := declaration.(*ast.FuncDecl)
		if !ok || function.Name.Name != "UseBootstrap" {
			continue
		}
		ast.Inspect(function.Body, func(node ast.Node) bool {
			assignment, ok := node.(*ast.AssignStmt)
			if !ok || len(assignment.Lhs) != 1 || len(assignment.Rhs) != 1 {
				return true
			}
			name, ok := assignment.Lhs[0].(*ast.Ident)
			if !ok {
				return true
			}
			if name.Name == "digest" {
				call, ok := assignment.Rhs[0].(*ast.CallExpr)
				if ok && len(call.Args) == 1 && isIdent(call.Fun, "codeDigest") && isIdent(call.Args[0], "value") {
					hashedInput = true
				}
			}
			if name.Name != "matches" {
				return true
			}
			comparison, ok := assignment.Rhs[0].(*ast.BinaryExpr)
			if !ok || comparison.Op != token.EQL {
				return true
			}
			one, ok := comparison.Y.(*ast.BasicLit)
			if !ok || one.Kind != token.INT || one.Value != "1" {
				return true
			}
			call, ok := comparison.X.(*ast.CallExpr)
			if !ok || len(call.Args) != 2 {
				return true
			}
			selector, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || !isIdent(selector.X, "subtle") || selector.Sel.Name != "ConstantTimeCompare" || !isIdent(call.Args[1], "digest") {
				return true
			}
			slice, ok := call.Args[0].(*ast.SliceExpr)
			if !ok || slice.Low != nil || slice.High != nil || slice.Max != nil {
				return true
			}
			expected, ok := slice.X.(*ast.SelectorExpr)
			comparedDigests = ok && isIdent(expected.X, "code") && expected.Sel.Name == "digest"
			return true
		})
	}
	if !hashedInput || !comparedDigests {
		t.Fatal("UseBootstrap must compare the stored digest and hashed input with subtle.ConstantTimeCompare")
	}
}

func isIdent(expression ast.Expr, name string) bool {
	identifier, ok := expression.(*ast.Ident)
	return ok && identifier.Name == name
}
func wrongName(value string) string {
	if len(value) == 0 {
		return "empty"
	}
	if len(value) > 100 {
		return "long"
	}
	return "mismatch"
}

func TestKillCancelsBootstrapAndRefusesTicketsAndCodes(t *testing.T) {
	table, _ := newTable(t)
	item, _ := table.Create("device-1")
	ticket, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	code, err := table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	table.Kill()
	if table.UseTicket(item.ID, ticket) || table.UseBootstrap(code) {
		t.Fatal("kill left a grant alive")
	}
	if _, err := table.MintTicket(item.ID); err == nil {
		t.Fatal("kill minted ticket")
	}
	if _, err := table.NewBootstrap(); err == nil {
		t.Fatal("kill minted bootstrap")
	}
	table.ClearKill()
	if table.UseBootstrap(code) {
		t.Fatal("clear revived bootstrap")
	}
}

// Additional coverage exercises concurrent public callers and existing failure paths.
func TestConcurrentConsumptionAndRevocation(t *testing.T) {
	table, _ := newTable(t)
	item, _ := table.Create("device-1")
	ticket, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	code, err := table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	ticketWins, codeWins := 0, 0
	var group sync.WaitGroup
	for range 40 {
		group.Go(func() {
			usedTicket := table.UseTicket(item.ID, ticket)
			usedCode := table.UseBootstrap(code)
			mu.Lock()
			if usedTicket {
				ticketWins++
			}
			if usedCode {
				codeWins++
			}
			mu.Unlock()
		})
	}
	group.Wait()
	if ticketWins != 1 || codeWins != 1 {
		t.Fatalf("ticket winners=%d bootstrap winners=%d", ticketWins, codeWins)
	}
	ended := 0
	table.OnEnd(func(string) { mu.Lock(); ended++; mu.Unlock() })
	for range 40 {
		group.Go(func() {
			table.Allowed(item.ID)
			table.Touch(item.ID)
			table.RevokeDevice(item.DeviceID)
			table.Revoke(item.ID)
			table.Kill()
		})
	}
	group.Wait()
	if table.Allowed(item.ID) || ended != 1 {
		t.Fatalf("revoke callbacks=%d", ended)
	}
}

func TestConcurrentCreateRotateAndTicketUse(t *testing.T) {
	table, _ := newTable(t)
	var group sync.WaitGroup
	for range 40 {
		group.Go(func() {
			item, err := table.Create("device-1")
			if err != nil {
				t.Error(err)
				return
			}
			next, err := table.Rotate(item.ID, StepUpRotation)
			if err != nil {
				t.Error(err)
				return
			}
			ticket, err := table.MintTicket(next.ID)
			if err != nil {
				t.Error(err)
				return
			}
			if !table.UseTicket(next.ID, ticket) {
				t.Error("fresh ticket denied")
			}
			table.Revoke(next.ID)
		})
	}
	group.Wait()
	table.Kill()
}

func TestExpiryChecksDoNotDependOnTimerScheduling(t *testing.T) {
	table, clock := newTable(t)
	item, _ := table.Create("device-1")
	ticket, _ := table.MintTicket(item.ID)
	code, _ := table.NewBootstrap()
	clock.mu.Lock()
	clock.now = clock.now.Add(time.Minute)
	clock.mu.Unlock()
	if table.UseTicket(item.ID, ticket) || table.UseBootstrap(code) {
		t.Fatal("delayed timer let an expired grant pass")
	}
	ended := 0
	table.OnEnd(func(string) { ended++ })
	clock.mu.Lock()
	clock.now = clock.now.Add(9 * time.Minute)
	clock.mu.Unlock()
	if _, ok := table.Get(item.ID); ok || table.Allowed(item.ID) || ended != 1 {
		t.Fatal("delayed timer let expired session pass")
	}
}

func TestGrantEntropyFailureDoesNotMint(t *testing.T) {
	table, _ := newTable(t)
	item, _ := table.Create("device-1")
	table.mu.Lock()
	table.config.Random = bytes.NewReader(nil)
	table.mu.Unlock()
	if _, err := table.MintTicket(item.ID); err == nil {
		t.Fatal("ticket without entropy")
	}
	if _, err := table.NewBootstrap(); err == nil {
		t.Fatal("bootstrap without entropy")
	}
}

func TestInvalidSessionConfiguration(t *testing.T) {
	valid := Config{AbsoluteTTL: time.Hour, IdleTTL: time.Minute, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3}
	for _, alter := range []func(*Config){
		func(c *Config) { c.AbsoluteTTL = 0 }, func(c *Config) { c.IdleTTL = 0 }, func(c *Config) { c.TicketTTL = 0 }, func(c *Config) { c.TicketTTL = time.Hour }, func(c *Config) { c.BootstrapTTL = 0 }, func(c *Config) { c.BootstrapTTL = time.Hour }, func(c *Config) { c.BootstrapAttempts = 0 }, func(c *Config) { c.BootstrapAttempts = 11 }, func(c *Config) { c.Now = time.Now },
	} {
		config := valid
		alter(&config)
		if _, err := New(config); err == nil {
			t.Fatal("invalid configuration accepted")
		}
	}
	table, err := New(valid)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(table.Kill)
	table.OnEnd(nil)
	if _, err := table.Create(""); err == nil {
		t.Fatal("missing device accepted")
	}
	item, err := table.Create("device-1")
	if err != nil || !table.Allowed(item.ID) {
		t.Fatal("default cryptographic random source failed")
	}
}

func TestSessionAuditContainsEventsButNoGrantOrIdentifier(t *testing.T) {
	var out bytes.Buffer
	log, err := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{4}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	table, _ := newTable(t)
	table.mu.Lock()
	table.config.Audit = log
	table.mu.Unlock()
	item, err := table.Create("device-secret")
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !table.UseTicket(item.ID, ticket) {
		t.Fatal("valid ticket denied")
	}
	code, err := table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	rotated, err := table.Rotate(item.ID, StepUpRotation)
	if err != nil {
		t.Fatal(err)
	}
	table.Kill()
	table.ClearKill()
	for _, secret := range []string{item.ID, rotated.ID, ticket, code, "device-secret"} {
		if strings.Contains(out.String(), secret) {
			t.Fatal("audit exposed identifier or grant")
		}
	}
	for _, kind := range []string{"session_created", "session_rotated", "session_ended", "ticket_minted", "ticket_used", "kill_switch"} {
		if !strings.Contains(out.String(), `"kind":"`+kind+`"`) {
			t.Fatalf("missing event %s", kind)
		}
	}
}
