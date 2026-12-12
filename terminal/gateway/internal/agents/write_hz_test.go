package agents

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// deadlineConn records the deadline of the context each write was given, and
// fails the write the way a stalled peer's does once that context ends.
type deadlineConn struct {
	deadlines chan time.Time
}

func (*deadlineConn) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	<-ctx.Done()
	return 0, nil, ctx.Err()
}
func (d *deadlineConn) Write(ctx context.Context, _ websocket.MessageType, _ []byte) error {
	at, ok := ctx.Deadline()
	if !ok {
		return errors.New("no deadline")
	}
	d.deadlines <- at
	return errors.New("stalled")
}
func (*deadlineConn) CloseNow() error { return nil }

// HZ FT2-203-F3 (M45): a Stream with no write timeout set bounds each write
// by WriteTimeout; one that sets its own uses that. Input and resize both
// go through the one write.
func TestHZStreamWriteDefaultsToWriteTimeout(t *testing.T) {
	for name, tc := range map[string]struct {
		set  time.Duration
		want time.Duration
	}{
		"unset":      {0, WriteTimeout},
		"configured": {3 * time.Second, 3 * time.Second},
	} {
		for op, do := range map[string]func(*Stream) error{
			"write":  func(s *Stream) error { _, err := s.Write([]byte("x")); return err },
			"resize": func(s *Stream) error { return s.Resize(24, 80) },
		} {
			t.Run(name+"/"+op, func(t *testing.T) {
				conn := &deadlineConn{deadlines: make(chan time.Time, 1)}
				s := fixStream(t, conn)
				s.writeTimeout = tc.set
				before := time.Now()
				if err := do(s); err == nil {
					t.Fatal("a stalled write succeeded")
				}
				got := (<-conn.deadlines).Sub(before)
				if got > tc.want+time.Second || got < tc.want-time.Second {
					t.Fatalf("the write was given %v, want %v", got, tc.want)
				}
			})
		}
	}
	if WriteTimeout != 10*time.Second {
		t.Fatalf("the default write timeout is %v", WriteTimeout)
	}
}
