package agent

import (
	"bytes"
	"context"
	"io"
	"os"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// stuckTerminal is a PTY whose program never drains its input: Write and
// Read block until Close, as a real PTY's do once its input buffer is full.
type stuckTerminal struct {
	closed chan struct{}
	once   sync.Once
}

func newStuck() *stuckTerminal { return &stuckTerminal{closed: make(chan struct{})} }

func (s *stuckTerminal) Read([]byte) (int, error)  { <-s.closed; return 0, io.EOF }
func (s *stuckTerminal) Write([]byte) (int, error) { <-s.closed; return 0, os.ErrClosed }
func (s *stuckTerminal) Resize(uint16, uint16) error {
	return nil
}
func (s *stuckTerminal) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

// closedTerminal records that Close was called and has returned.
type closedTerminal struct {
	Terminal
	done chan struct{}
	once sync.Once
}

func (c *closedTerminal) Close() error {
	err := c.Terminal.Close()
	c.once.Do(func() { close(c.done) })
	return err
}

// slotsFree waits until the agent holds no stream slot.
func slotsFree(t *testing.T, a *Agent, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for len(a.slots) != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("%d stream slot(s) still held after %v", len(a.slots), within)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Review 149 F1: a program that stops draining its input (raw mode, no
// echo, never reads) fills the PTY's input buffer. The hub closing the
// stream must still end it: the PTY is closed and the slot released.
func TestStalledPTYEndsWhenHubCloses(t *testing.T) {
	h := startHub(t)
	terms := make(chan *closedTerminal, 1)
	r, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(ctx context.Context, argv []string, o term.Options) (Terminal, error) {
			p, err := term.Start(ctx, []string{"/bin/sh", "-c", "stty raw -echo; printf ready; sleep 300"}, o)
			if err != nil {
				return nil, err
			}
			ct := &closedTerminal{Terminal: p, done: make(chan struct{})}
			terms <- ct
			return ct, nil
		}
	})
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	if got := streamRead(t, hs, 5); string(got) != "ready" {
		t.Fatalf("ready %q", got)
	}
	ct := waitFor(t, terms, "PTY start")
	// Far more than any PTY input buffer, well inside every agent bound.
	frame := make([]byte, 32<<10)
	for i := range frame {
		frame[i] = 'x'
	}
	for range 4 {
		streamWrite(t, hs, websocket.MessageBinary, frame)
	}
	time.Sleep(200 * time.Millisecond) // let the agent reach the stalled write
	closed := make(chan struct{})
	go func() { hs.c.Close(websocket.StatusNormalClosure, ""); close(closed) }()
	select {
	case <-ct.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the hub closed the stream but the stalled PTY was left open")
	}
	slotsFree(t, r.agent, 5*time.Second)
	<-closed
}

// A PTY that never drains holds at most a bounded amount of queued input:
// past it the stream ends, the PTY is closed and the slot released.
func TestFullInputQueueEndsStream(t *testing.T) {
	h := startHub(t)
	stuck := newStuck()
	r, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return stuck, nil }
	})
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	frame := make([]byte, 32<<10)
	go func() {
		// 2 MiB: more than the agent queues for a PTY. Writes fail once the
		// agent has ended the stream.
		for range 64 {
			if hs.c.Write(hs.ctx, websocket.MessageBinary, frame) != nil {
				return
			}
		}
	}()
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
	select {
	case <-stuck.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the PTY was left open")
	}
	slotsFree(t, r.agent, 5*time.Second)
}

// Many small frames are bounded too: a PTY that never drains ends the
// stream after at most maxQueuedFrames of them, whatever their size.
func TestManySmallFramesEndStream(t *testing.T) {
	h := startHub(t)
	stuck := newStuck()
	r, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return stuck, nil }
	})
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	go func() {
		for range 2 * maxQueuedFrames {
			if hs.c.Write(hs.ctx, websocket.MessageBinary, []byte("k")) != nil {
				return
			}
		}
	}()
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
	slotsFree(t, r.agent, 5*time.Second)
}

// Input the PTY takes frees its place in the queue: a draining PTY receives
// far more than the queue holds, every byte in order, and the stream stays up.
// The hub paces itself, a quarter of the queue at a time.
func TestDrainedInputFreesQueue(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	waitFor(t, r.starts.terms, "PTY start")
	const size, perRound = 32 << 10, maxQueued / 4 / (32 << 10)
	for round := range 12 {
		var want []byte
		for i := range perRound {
			f := make([]byte, size)
			for j := range f {
				f[j] = byte(round + i + j)
			}
			want = append(want, f...)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			for i := range perRound {
				if hs.c.Write(hs.ctx, websocket.MessageBinary, want[i*size:(i+1)*size]) != nil {
					return
				}
			}
		}()
		if got := streamRead(t, hs, len(want)); !bytes.Equal(got, want) {
			t.Fatal("echoed input differs in round", round)
		}
		<-done
	}
}

// lateTerminal's Write returns only when the test releases it, even after Close.
type lateTerminal struct {
	stuckTerminal
	writing chan struct{}
	release chan struct{}
}

func (l *lateTerminal) Write([]byte) (int, error) {
	close(l.writing)
	<-l.release
	return 0, os.ErrClosed
}

// A stream keeps its slot until its PTY writer has returned: no goroutine
// of an ended stream outlives the slot it held.
func TestSlotHeldUntilWriterReturns(t *testing.T) {
	h := startHub(t)
	late := &lateTerminal{stuckTerminal: *newStuck(), writing: make(chan struct{}), release: make(chan struct{})}
	r, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return late, nil }
	})
	defer func() {
		select {
		case <-late.release:
		default:
			close(late.release)
		}
	}()
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	streamWrite(t, hs, websocket.MessageBinary, []byte("k"))
	waitFor(t, late.writing, "PTY write")
	go hs.c.Close(websocket.StatusNormalClosure, "")
	waitFor(t, late.closed, "PTY close")
	time.Sleep(300 * time.Millisecond)
	if len(r.agent.slots) != 1 {
		t.Fatal("the slot was released while the PTY writer was still running")
	}
	close(late.release)
	slotsFree(t, r.agent, 5*time.Second)
}
