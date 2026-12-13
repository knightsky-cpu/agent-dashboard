package agent

import (
	"crypto/ecdsa"
	"path/filepath"
	"strings"
	"sync"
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

// A tab refused for being signed before the start must not use up its nonce.
func TestFXRefusedPreStartTabDoesNotUseItsNonce(t *testing.T) {
	owner := newKey(t)
	t0 := time.Now()
	nonce := []byte("fixed-nonce-0001")
	a, _ := agentStartedAt(t, owner, t0)
	frame := func(ts time.Time) agentproto.Frame {
		return grant{origin: ownerOrigin, owner: owner, expires: ts.Add(time.Hour), ts: ts, nonce: nonce}.apply(t, agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1"})
	}
	if a.authorize(frame(t0.Add(-time.Millisecond)), "attach", "lab-term-1") {
		t.Fatal("a tab 1 ms before the start was accepted")
	}
	if !a.authorize(frame(t0), "attach", "lab-term-1") {
		t.Error("a refused pre-start tab used up its nonce: the same nonce signed at the start was refused")
	}
}

// If the wall clock steps back after the start (it started ahead, then time
// sync corrected it), the recorded start is lowered to the corrected time.
func TestFXClockStepBackLowersTheRecordedStart(t *testing.T) {
	owner := newKey(t)
	t0 := time.Now()
	a, c := agentStartedAt(t, owner, t0.Add(time.Hour))
	c.add(-time.Hour)
	if a.authorize(fxFrame(t, owner, t0.Add(-time.Millisecond), "attach", "lab-term-1"), "attach", "lab-term-1") {
		t.Error("a tab signed 1 ms before the corrected time was accepted")
	}
	if !a.authorize(fxFrame(t, owner, t0.Add(time.Second), "attach", "lab-term-1"), "attach", "lab-term-1") {
		t.Error("after the clock stepped back, a tab signed after the corrected time was refused")
	}
}

// The recorded start is shared state: concurrent authorizations are safe.
func TestFXStartCapIsRaceFree(t *testing.T) {
	owner := newKey(t)
	t0 := time.Now()
	a, c := agentStartedAt(t, owner, t0.Add(time.Hour))
	c.add(-time.Hour)
	frames := make([]agentproto.Frame, 8)
	for i := range frames {
		frames[i] = fxFrame(t, owner, t0.Add(time.Second), "attach", "lab-term-1")
	}
	var wg sync.WaitGroup
	for _, f := range frames {
		wg.Add(1)
		go func(f agentproto.Frame) { defer wg.Done(); a.authorize(f, "attach", "lab-term-1") }(f)
	}
	wg.Wait()
}

// FXP2-1: time.Now carries a monotonic reading, and comparing two readings
// ignores wall-clock steps. The recorded start must be wall-clock only, so a
// time sync step back is seen by every comparison with it.
func TestFXRecordedStartHasNoMonotonicReading(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if err := PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	a, err := New(Config{Hub: ownerOrigin, Machine: "alpha", Key: newKey(t), StateDir: dir, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	if s := a.started.String(); strings.Contains(s, "m=") {
		t.Errorf("the recorded start keeps a monotonic reading: %s", s)
	}
}

func TestFXLoweredStartHasNoMonotonicReading(t *testing.T) {
	owner := newKey(t)
	t0 := time.Now()
	a, c := agentStartedAt(t, owner, t0.Add(time.Hour))
	c.add(-time.Hour)
	a.authorize(fxFrame(t, owner, t0.Add(time.Second), "attach", "lab-term-1"), "attach", "lab-term-1")
	if s := a.started.String(); strings.Contains(s, "m=") {
		t.Errorf("the lowered start keeps a monotonic reading: %s", s)
	}
	if a.started.UnixMilli() != t0.UnixMilli() {
		t.Errorf("the start was not lowered to the corrected wall time")
	}
}
