package agent

import (
	"crypto/ecdsa"
	"path/filepath"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// FX PB-7: nonces live in memory, so a restarted agent refuses any owner tab
// or end statement signed before this process started.

// agentStartedAt is a pinned agent whose clock reads start when it is built.
func agentStartedAt(t *testing.T, owner *ecdsa.PrivateKey, start time.Time) (*Agent, *clock) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "state")
	if err := PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	c := &clock{now: start}
	a, err := New(Config{Hub: ownerOrigin, Machine: "alpha", Key: newKey(t), StateDir: dir, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(owner)}))
	return a, c
}

func fxFrame(t *testing.T, owner *ecdsa.PrivateKey, ts time.Time, typ, name string) agentproto.Frame {
	t.Helper()
	return grant{origin: ownerOrigin, owner: owner, expires: ts.Add(time.Hour), ts: ts}.apply(t, agentproto.Frame{Type: typ, ID: "1", Name: name})
}

func TestFXRestartedAgentRefusesATabSignedBeforeItStarted(t *testing.T) {
	owner := newKey(t)
	t0 := time.Now()
	for _, tc := range []struct{ typ, name string }{{"attach", "lab-term-1"}, {"end", "lab-term-1"}} {
		a, ca := agentStartedAt(t, owner, t0)
		ca.add(time.Second)
		f := fxFrame(t, owner, ca.Now(), tc.typ, tc.name)
		if !a.authorize(f, tc.typ, tc.name) {
			t.Fatalf("%s: agent A refused a fresh tab", tc.typ)
		}
		// Agent B restarts after the tab was signed; its nonce cache is empty.
		b, _ := agentStartedAt(t, owner, t0.Add(10*time.Second))
		if b.authorize(f, tc.typ, tc.name) {
			t.Errorf("%s: a restarted agent accepted a tab signed before it started", tc.typ)
		}
	}
}

func TestFXRestartedAgentAcceptsATabSignedAfterItStarted(t *testing.T) {
	owner := newKey(t)
	t0 := time.Now()
	for _, tc := range []struct{ typ, name string }{{"attach", "lab-term-1"}, {"end", "lab-term-1"}} {
		b, cb := agentStartedAt(t, owner, t0)
		// The agent's clock moves on; the start time is fixed at creation.
		cb.add(5 * time.Second)
		if !b.authorize(fxFrame(t, owner, t0.Add(time.Second), tc.typ, tc.name), tc.typ, tc.name) {
			t.Errorf("%s: a tab signed after the start was refused once the clock moved on", tc.typ)
		}
		// A tab signed exactly at the start is not earlier than it.
		if !b.authorize(fxFrame(t, owner, t0, tc.typ, tc.name), tc.typ, tc.name) {
			t.Errorf("%s: a tab signed at the start instant was refused", tc.typ)
		}
		if b.authorize(fxFrame(t, owner, t0.Add(-time.Millisecond), tc.typ, tc.name), tc.typ, tc.name) {
			t.Errorf("%s: a tab 1 ms before the start was accepted", tc.typ)
		}
	}
}
