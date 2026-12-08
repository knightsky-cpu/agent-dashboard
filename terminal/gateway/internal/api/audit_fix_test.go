package api

import (
	"context"
	"strings"
	"testing"
	"time"
)

// Audit fix gateway-4 through the hub's routes: the API's own registry writes
// to the API's audit log, and a refused agent signature leaves a trace.

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestFixAgentRoutesAreAudited(t *testing.T) {
	out := &lockedLog{}
	f := setupLogged(t, out)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	if out.count("agent_enrolled") != 1 {
		t.Fatal("enrollment not audited", out.String())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "connection not audited", func() bool { return out.count("agent_connected") == 1 })
	a.conn.CloseNow()
	waitFor(t, "disconnection not audited", func() bool { return out.count("agent_disconnected") == 1 })

	// Signed by another key: refused, and written down.
	bad := newFakeAgent(t, server, "beta", newAgentKey(t))
	if err := bad.connect(ctx, nil); err == nil {
		t.Fatal("a bad signature connected")
	}
	waitFor(t, "a refused signature left no trace", func() bool { return out.count("agent_refused") == 1 })
	if strings.Contains(out.String(), "beta") {
		t.Fatal("machine name logged in the clear")
	}
}
