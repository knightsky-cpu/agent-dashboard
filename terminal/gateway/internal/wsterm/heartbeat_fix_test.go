package wsterm

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Audit fix gateway-1: the bridge pings each browser socket and ends one
// whose pong is late, closing its terminal as a normal disconnect would. A
// library client that is never read never answers a ping, while its TCP
// connection stays open: that is a phone whose network went away.

// setHeartbeat shortens the bridge's ping pace for a test.
func (b *Bridge) setHeartbeat(every, within time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pingEvery, b.pongWithin = every, within
}

type quietTerminal struct {
	once   sync.Once
	closed chan struct{}
	inputs chan []byte
}

func newQuietTerminal() *quietTerminal {
	return &quietTerminal{closed: make(chan struct{}), inputs: make(chan []byte, 16)}
}
func (q *quietTerminal) Read([]byte) (int, error) { <-q.closed; return 0, context.Canceled }
func (q *quietTerminal) Write(b []byte) (int, error) {
	select {
	case q.inputs <- append([]byte(nil), b...):
	default:
	}
	return len(b), nil
}
func (q *quietTerminal) Resize(uint16, uint16) error { return nil }
func (q *quietTerminal) Close() error                { q.once.Do(func() { close(q.closed) }); return nil }

func TestFixSilentBrowserSocketEnds(t *testing.T) {
	terminal := newQuietTerminal()
	bridge, _, origin := setup(t, terminal)
	bridge.setHeartbeat(50*time.Millisecond, 150*time.Millisecond)
	dial(t, origin) // never read: pings go unanswered
	select {
	case <-terminal.closed:
	case <-time.After(3 * time.Second):
		t.Fatal("a silent browser socket kept its terminal")
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		bridge.mu.Lock()
		n := len(bridge.sockets)
		bridge.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the silent socket stayed in the bridge")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestFixAnsweringBrowserSocketStays(t *testing.T) {
	terminal := newQuietTerminal()
	bridge, _, origin := setup(t, terminal)
	bridge.setHeartbeat(50*time.Millisecond, 150*time.Millisecond)
	c := dial(t, origin)
	ctx := testContext(t)
	go func() {
		for {
			if _, _, err := c.Read(ctx); err != nil {
				return
			}
		}
	}()
	time.Sleep(500 * time.Millisecond)
	select {
	case <-terminal.closed:
		t.Fatal("a browser socket that answers pings was ended")
	default:
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	select {
	case b := <-terminal.inputs:
		if string(b) != "x" {
			t.Fatalf("input %q", b)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("input did not reach the terminal")
	}
}
