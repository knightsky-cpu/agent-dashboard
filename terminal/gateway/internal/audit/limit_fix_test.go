package audit

import (
	"bytes"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// Audit fix gateway-2: unauthenticated lines are limited per source and
// minute; authenticated ones (Record) never are.

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *fakeClock) add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func limitedLog(t *testing.T) (*Log, *bytes.Buffer, *fakeClock) {
	t.Helper()
	var out bytes.Buffer
	clock := &fakeClock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	l, err := New(&out, clock.Now, bytes.NewReader(bytes.Repeat([]byte{6}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	return l, &out, clock
}

func kinds(out *bytes.Buffer, kind string) int {
	return strings.Count(out.String(), `"kind":"`+kind+`"`)
}

func TestFixUnauthenticatedLinesPerSource(t *testing.T) {
	l, out, clock := limitedLog(t)
	for i := 0; i < 3*unauthenticatedBurst; i++ {
		if err := l.RecordFrom("203.0.113.9", GateRejected, "", "", RootRoute, BadHost); err != nil {
			t.Fatal(err)
		}
		_ = l.RecordAgentFrom("203.0.113.9", AgentRefused, "beta", AgentConnectRoute, NoReason)
	}
	if n := kinds(out, "gate_rejected") + kinds(out, "agent_refused"); n != unauthenticatedBurst {
		t.Fatal("one source wrote", n, "lines")
	}
	if n := kinds(out, "audit_suppressed"); n != 1 {
		t.Fatal("suppression marked", n, "times")
	}
	if strings.Contains(out.String(), "203.0.113.9") {
		t.Fatal("source address logged")
	}
	// Another source has its own budget; authenticated lines have none.
	_ = l.RecordFrom("203.0.113.2", GateRejected, "", "", RootRoute, BadHost)
	for i := 0; i < 3*unauthenticatedBurst; i++ {
		_ = l.Record(TicketMinted, "session", "", TicketRoute, NoReason)
	}
	if kinds(out, "gate_rejected")+kinds(out, "agent_refused") != unauthenticatedBurst+1 || kinds(out, "ticket_minted") != 3*unauthenticatedBurst {
		t.Fatal(out.String())
	}
	// An in-process caller ("") is not limited.
	for i := 0; i < 3*unauthenticatedBurst; i++ {
		_ = l.RecordFrom("", PairingRedemptionFailed, "", "", RootRoute, DeviceRefused)
	}
	if kinds(out, "pairing_redemption_failed") != 3*unauthenticatedBurst {
		t.Fatal("an in-process caller was limited")
	}
	// A new minute is a new budget.
	clock.add(unauthenticatedWindow - time.Nanosecond)
	_ = l.RecordFrom("203.0.113.9", GateRejected, "", "", RootRoute, BadHost)
	if kinds(out, "gate_rejected")+kinds(out, "agent_refused") != unauthenticatedBurst+1 {
		t.Fatal("the budget came back within the minute")
	}
	clock.add(time.Nanosecond)
	_ = l.RecordFrom("203.0.113.9", GateRejected, "", "", RootRoute, BadHost)
	if kinds(out, "gate_rejected")+kinds(out, "agent_refused") != unauthenticatedBurst+2 {
		t.Fatal("the budget did not come back after the minute")
	}
}

// A clock that steps back starts a new minute rather than stretching the old.
func TestFixClockStepBackStartsANewWindow(t *testing.T) {
	l, out, clock := limitedLog(t)
	for i := 0; i < unauthenticatedBurst+5; i++ {
		_ = l.RecordFrom("203.0.113.9", GateRejected, "", "", RootRoute, BadHost)
	}
	clock.add(-time.Second)
	_ = l.RecordFrom("203.0.113.9", GateRejected, "", "", RootRoute, BadHost)
	if kinds(out, "gate_rejected") != unauthenticatedBurst+1 {
		t.Fatal(kinds(out, "gate_rejected"))
	}
}

func TestFixSourceTableIsBounded(t *testing.T) {
	l, out, _ := limitedLog(t)
	for i := 0; i < maxSources; i++ {
		_ = l.RecordFrom(fmt.Sprintf("source-%d", i), GateRejected, "", "", RootRoute, BadHost)
	}
	if len(l.spent) != maxSources {
		t.Fatal(len(l.spent))
	}
	// Past the table's size, new sources share one budget.
	for i := 0; i < 3*unauthenticatedBurst; i++ {
		_ = l.RecordFrom(fmt.Sprintf("more-%d", i), GateRejected, "", "", RootRoute, BadHost)
	}
	if len(l.spent) != maxSources+1 || kinds(out, "gate_rejected") != maxSources+unauthenticatedBurst {
		t.Fatal(len(l.spent), kinds(out, "gate_rejected"))
	}
}
