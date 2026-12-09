package agents

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Pass FT2, review 184 F1, F2 and F6, the hub side of a stream, on real
// loopback connections. Only what the agent sent is progress (a frame read
// from it, or a pong); a completed input or resize write is not, but it lets
// the next ping wait up to the allowance.

// ft2Stream is a hub Stream on a loopback socket to an agent that never reads
// (so never answers a ping), with the bridge's output loop waiting in Read.
func ft2Stream(t *testing.T, allowance time.Duration) (*Stream, *websocket.Conn) {
	t.Helper()
	hold := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
		if err != nil {
			return
		}
		defer c.CloseNow()
		select { // open, and reading nothing
		case <-hold:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(hold); server.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		t.Fatal(err)
	}
	s := fixStream(t, c)
	s.allowance = allowance
	go func() { _, _ = s.Read(make([]byte, 64)) }()
	return s, c
}

// drip calls write every 50 ms until the stream ends: a few bytes at a time,
// far too few to fill a socket buffer.
func drip(s *Stream, write func() error) {
	for {
		if write() != nil {
			return
		}
		select {
		case <-s.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// 184 F1: an agent that stopped reading while its socket stays open, with
// typed input dripping to it. Every write completes, which once counted as
// progress and kept the stream open for good. (The allowance is the pong
// timeout here, so this measures only that writes are not progress.)
func TestFT2InputToAStoppedAgentEndsTheStream(t *testing.T) {
	const every, within = 500 * time.Millisecond, 500 * time.Millisecond
	s, c := ft2Stream(t, within)
	go drip(s, func() error { _, err := s.Write([]byte("x")); return err })
	go s.Heartbeat(c.Ping, every, within)
	start := time.Now()
	if !ended(s, every+within+time.Second) {
		t.Fatal("an agent that stopped reading kept its stream while input dripped to it")
	}
	if d := time.Since(start); d < every {
		t.Fatal("ended after", d)
	}
}

// 184 F6: a resize is a write like any other: not progress.
func TestFT2ResizesToAStoppedAgentEndTheStream(t *testing.T) {
	const every, within = 500 * time.Millisecond, 500 * time.Millisecond
	s, c := ft2Stream(t, within)
	go drip(s, func() error { return s.Resize(24, 80) })
	go s.Heartbeat(c.Ping, every, within)
	if !ended(s, every+within+time.Second) {
		t.Fatal("an agent that stopped reading kept its stream while resizes dripped to it")
	}
}

// 184 F2 and F6: input and resize writes that complete are flowing output,
// so the ping waits up to the allowance, and no longer.
func TestFT2WritesToTheAgentGiveTheAllowance(t *testing.T) {
	for _, c := range []struct {
		name  string
		write func(*Stream) error
	}{
		{"input", func(s *Stream) error { _, err := s.Write([]byte("x")); return err }},
		{"resize", func(s *Stream) error { return s.Resize(24, 80) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			const every, within, allowance = 500 * time.Millisecond, 500 * time.Millisecond, 2500 * time.Millisecond
			s, conn := ft2Stream(t, allowance)
			go drip(s, func() error { return c.write(s) })
			go s.Heartbeat(conn.Ping, every, within)
			start := time.Now()
			if !ended(s, every+allowance+time.Second) {
				t.Fatal("not ended within the allowance")
			}
			if d := time.Since(start); d < allowance {
				t.Fatal("ended after", d, "before the allowance ran out")
			}
		})
	}
}

// Without writes the normal pong timeout holds, however long the allowance.
func TestFT2QuietStreamKeepsThePongTimeout(t *testing.T) {
	const every, within = 300 * time.Millisecond, 300 * time.Millisecond
	s, c := ft2Stream(t, time.Hour)
	go s.Heartbeat(c.Ping, every, within)
	if !ended(s, every+within+time.Second) {
		t.Fatal("a quiet stream got the allowance")
	}
}
