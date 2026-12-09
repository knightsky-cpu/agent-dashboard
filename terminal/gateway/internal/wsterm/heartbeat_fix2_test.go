package wsterm

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Review 178 F1: the library wraps each ping's write in its own 5 s timeout,
// shorter than PingTimeout. A writer holding the frame lock past it makes the
// ping fail early, while the heartbeat's own context is still live. That ping
// failed all the same: the socket ends as a normal disconnect would, and the
// heartbeat never leaves a live socket unwatched.

// controlWriteTimeout fails as the vendored writeControl does when its 5 s
// runs out before the heartbeat's own deadline.
func controlWriteTimeout(context.Context) error {
	return fmt.Errorf("failed to ping: failed to write control frame opPing: %w", context.DeadlineExceeded)
}

func TestFix2EarlyPingFailureEndsTheSocket(t *testing.T) {
	for _, c := range []struct {
		name string
		ping func(context.Context) error
	}{
		{"control write timeout", controlWriteTimeout},
		{"any other error", func(context.Context) error { return errors.New("broken pipe") }},
	} {
		t.Run(c.name, func(t *testing.T) {
			s, _, _, codes := unitSocket(t, funcGate(func(string) bool { return true }))
			done := make(chan struct{})
			go func() { defer close(done); s.heartbeat(c.ping, 10*time.Millisecond, 10*time.Second, 30*time.Second) }()
			select {
			case <-s.stopping:
			case <-time.After(2 * time.Second):
				t.Fatal("a failed ping left the socket open")
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("the heartbeat did not end with the socket")
			}
			select {
			case code := <-codes:
				if code != websocket.StatusGoingAway {
					t.Fatalf("close=%d", code)
				}
			case <-time.After(time.Second):
				t.Fatal("no close frame")
			}
		})
	}
}

// A healthy ping keeps the socket: only a failure ends it.
func TestFix2AnsweredPingsKeepTheSocket(t *testing.T) {
	s, _, _, _ := unitSocket(t, funcGate(func(string) bool { return true }))
	pings := make(chan struct{}, 64)
	go s.heartbeat(func(context.Context) error {
		select {
		case pings <- struct{}{}:
		default:
		}
		return nil
	}, 5*time.Millisecond, time.Second, 30*time.Second)
	for i := 0; i < 5; i++ {
		select {
		case <-pings:
		case <-time.After(2 * time.Second):
			t.Fatal("the heartbeat stopped pinging")
		}
	}
	select {
	case <-s.stopping:
		t.Fatal("answered pings ended the socket")
	default:
	}
}
