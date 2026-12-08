package agents

import (
	"context"
	"testing"
	"time"
)

// Audit fix gateway-1, the hub side of a stream. The agent's pong is read
// only while the bridge's output loop waits in Stream.Read. When the bridge is
// busy writing to a slow browser, nothing reads the agent's socket, so a late
// pong proves nothing; nor does it when the agent sent data meanwhile.

func fixStream(t *testing.T, conn StreamConn) *Stream {
	t.Helper()
	r, _, _ := newRegistry(t, Config{})
	ctx, cancel := context.WithCancel(context.Background())
	s := &Stream{registry: r, machine: "alpha", conn: conn, ctx: ctx, cancel: cancel, done: make(chan struct{})}
	r.mu.Lock()
	r.streams[s] = struct{}{}
	r.mu.Unlock()
	t.Cleanup(func() { s.Close() })
	return s
}

// late never sees a pong.
func late(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }

const (
	fixEvery  = 20 * time.Millisecond
	fixWithin = 40 * time.Millisecond
)

func ended(s *Stream, within time.Duration) bool {
	select {
	case <-s.Done():
		return true
	case <-time.After(within):
		return false
	}
}

func TestFixHeartbeatEndsAStreamWhoseReaderHearsNothing(t *testing.T) {
	s := fixStream(t, newFakeStream())
	go func() { _, _ = s.Read(make([]byte, 8)) }()
	go s.Heartbeat(late, fixEvery, fixWithin)
	if !ended(s, 2*time.Second) {
		t.Fatal("a silent agent stream stayed open")
	}
}

func TestFixHeartbeatSparesAStreamNobodyReads(t *testing.T) {
	s := fixStream(t, newFakeStream())
	// No Read is in progress: the bridge is writing to a slow browser.
	go s.Heartbeat(late, fixEvery, fixWithin)
	if ended(s, 20*fixEvery) {
		t.Fatal("a stream was ended while nothing read its pongs")
	}
}

func TestFixHeartbeatSparesAStreamThatSendsData(t *testing.T) {
	conn := newFakeStream()
	s := fixStream(t, conn)
	go func() {
		b := make([]byte, 8)
		for {
			if _, err := s.Read(b); err != nil {
				return
			}
		}
	}()
	// Output arrives during every wait, but the pong is late each time.
	go s.Heartbeat(func(ctx context.Context) error {
		conn.toHub <- []byte("x")
		return late(ctx)
	}, fixEvery, fixWithin)
	if ended(s, 20*fixEvery) {
		t.Fatal("a stream that sends data was ended")
	}
}
