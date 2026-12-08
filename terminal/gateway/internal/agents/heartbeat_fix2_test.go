package agents

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

// Review 178 F1, the hub side of a stream: a ping that fails before the
// heartbeat's own deadline (the library's 5 s control-write timeout while a
// Write holds the socket) ends the stream as a disconnect would, and the
// heartbeat never leaves a live stream unwatched.
func TestFix2EarlyPingFailureEndsTheStream(t *testing.T) {
	for _, c := range []struct {
		name string
		ping func(context.Context) error
	}{
		{"control write timeout", func(context.Context) error {
			return fmt.Errorf("failed to ping: failed to write control frame opPing: %w", context.DeadlineExceeded)
		}},
		{"any other error", func(context.Context) error { return errors.New("broken pipe") }},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := fixStream(t, newFakeStream())
			go func() { _, _ = s.Read(make([]byte, 8)) }()
			done := make(chan struct{})
			go func() { defer close(done); s.Heartbeat(c.ping, fixEvery, 10*time.Second) }()
			if !ended(s, 2*time.Second) {
				t.Fatal("a failed ping left the stream open")
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("the heartbeat outlived the stream")
			}
		})
	}
}

// Review 178 F4: Heartbeat must take the frame count before it looks at the
// reading flag. Otherwise a Read that finishes a frame between the two loads
// and then waits on a slow browser leaves a count that a late pong cannot
// move, and a healthy stream is closed. heartbeatGapHook runs between the
// loads; here it is that Read.
func TestFix2FrameCountIsTakenBeforeTheReadingFlag(t *testing.T) {
	s := fixStream(t, newFakeStream())
	s.reading.Store(true) // a Read waits on the agent
	var once sync.Once
	hook := func() {
		once.Do(func() {
			// The Read gets a frame, then blocks writing it to the browser.
			s.reading.Store(false)
			s.frames.Add(1)
		})
	}
	heartbeatGapHook.Store(&hook)
	t.Cleanup(func() { heartbeatGapHook.Store(nil) })
	go s.Heartbeat(late, fixEvery, fixWithin)
	if ended(s, 20*fixEvery) {
		t.Fatal("a stream whose reader was busy with a frame was ended")
	}
}
