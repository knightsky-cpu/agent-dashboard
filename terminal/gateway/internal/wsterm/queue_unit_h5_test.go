package wsterm

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// queueSocket is a socket whose connection replays frames, for the reader and
// writer run one at a time without a listener.
func queueSocket(t *testing.T, terminal Terminal, gate Gate, frames func(i int) (websocket.MessageType, []byte)) (*socket, <-chan websocket.StatusCode) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	codes := make(chan websocket.StatusCode, 1)
	i := 0
	conn := &fakeConnection{read: func(ctx context.Context) (websocket.MessageType, []byte, error) {
		if frames == nil {
			<-ctx.Done()
			return 0, nil, ctx.Err()
		}
		kind, b := frames(i)
		i++
		if b == nil {
			<-ctx.Done()
			return 0, nil, ctx.Err()
		}
		return kind, b, nil
	}, write: func([]byte) error { return nil }, close: func(code websocket.StatusCode) error { codes <- code; return nil }}
	s := newSocket(&Bridge{gate: gate}, "session-a", terminal, conn, nil, ctx, cancel)
	t.Cleanup(func() {
		s.stop(websocket.StatusNormalClosure)
		cancel()
		select {
		case <-s.closed:
		case <-time.After(time.Second):
			t.Error("socket cleanup stuck")
		}
	})
	return s, codes
}

// writeFor runs the writer until it returns, for at most a second: a writer
// that should have stopped but waits for more input fails the test instead.
func writeFor(t *testing.T, s *socket) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); s.writeInput() }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Error("the writer did not stop")
		s.stop(websocket.StatusNormalClosure)
		<-done
	}
}

func wantCode(t *testing.T, codes <-chan websocket.StatusCode, want websocket.StatusCode) {
	t.Helper()
	select {
	case code := <-codes:
		if code != want {
			t.Fatalf("close=%d want %d", code, want)
		}
	case <-time.After(time.Second):
		t.Fatal("missing close")
	}
}

var allow = funcGate(func(string) bool { return true })

// With no writer draining it, the queue takes exactly 1024 frames.
func TestH5QueueFrameBound(t *testing.T) {
	s, codes := queueSocket(t, newTerminal(t), allow, func(int) (websocket.MessageType, []byte) {
		return websocket.MessageBinary, []byte{'x'}
	})
	s.readInput()
	wantCode(t, codes, websocket.StatusGoingAway)
	if len(s.queue) != maxQueuedFramesForTest || s.queued.Load() != maxQueuedFramesForTest {
		t.Fatalf("queued %d frames, %d bytes", len(s.queue), s.queued.Load())
	}
}

// With no writer draining it, the queue takes exactly 1 MiB of input.
func TestH5QueueByteBound(t *testing.T) {
	frame := bytes.Repeat([]byte{'y'}, maxMessage)
	s, codes := queueSocket(t, newTerminal(t), allow, func(int) (websocket.MessageType, []byte) {
		return websocket.MessageBinary, frame
	})
	s.readInput()
	wantCode(t, codes, websocket.StatusGoingAway)
	if len(s.queue) != 16 || s.queued.Load() != 1<<20 {
		t.Fatalf("queued %d frames, %d bytes", len(s.queue), s.queued.Load())
	}
}

// Resizes count as frames, not bytes, and are queued too.
func TestH5QueueCountsResizesAsFrames(t *testing.T) {
	s, codes := queueSocket(t, newTerminal(t), allow, func(int) (websocket.MessageType, []byte) {
		return websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)
	})
	s.readInput()
	wantCode(t, codes, websocket.StatusGoingAway)
	if len(s.queue) != maxQueuedFramesForTest || s.queued.Load() != 0 {
		t.Fatalf("queued %d frames, %d bytes", len(s.queue), s.queued.Load())
	}
}

// Written frames free their room: a stream carries far more than 1 MiB in all.
func TestH5WriterFreesQueueRoom(t *testing.T) {
	frame := bytes.Repeat([]byte{'z'}, maxMessage)
	terminal := newTerminal(t)
	total := 40
	s, codes := queueSocket(t, terminal, allow, func(i int) (websocket.MessageType, []byte) {
		if i >= total {
			return 0, nil
		}
		// Keep at most eight frames ahead of the terminal, as a paced client
		// would: only the room freed by written frames lets the rest in.
		deadline := time.Now().Add(5 * time.Second)
		for len(terminal.inputBytes()) < (i-8)*maxMessage && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
		}
		return websocket.MessageBinary, frame
	})
	done := make(chan struct{})
	go func() { defer close(done); s.writeInput() }()
	drained := make(chan struct{})
	defer close(drained)
	go func() {
		for {
			select {
			case <-terminal.inputs:
			case <-drained:
				return
			}
		}
	}()
	go s.readInput()
	// The writer frees a frame's room just after its write lands: wait for
	// both, so the check below never races the last decrement.
	deadline := time.Now().Add(5 * time.Second)
	for (len(terminal.inputBytes()) < total*maxMessage || s.queued.Load() != 0) && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if len(terminal.inputBytes()) != total*maxMessage || s.queued.Load() != 0 {
		t.Fatalf("wrote %d bytes, %d still counted", len(terminal.inputBytes()), s.queued.Load())
	}
	select {
	case code := <-codes:
		t.Fatal("stream ended", code)
	default:
	}
	s.stop(websocket.StatusNormalClosure)
	<-done
}

// The writer checks the gate before each frame it applies.
func TestH5WriterGateBeforeApplying(t *testing.T) {
	for _, item := range []inputItem{{b: []byte("late")}, {rows: 24, cols: 80}} {
		terminal := newTerminal(t)
		s, codes := queueSocket(t, terminal, funcGate(func(string) bool { return false }), nil)
		s.queue <- item
		s.queued.Add(int64(len(item.b)))
		writeFor(t, s)
		wantCode(t, codes, websocket.StatusPolicyViolation)
		if len(terminal.inputBytes()) != 0 || len(terminal.sizes) != 0 {
			t.Fatal("revoked frame applied")
		}
	}
}

// Once the stream is stopping, the writer takes no further queued frame.
func TestH5WriterTakesNothingAfterStop(t *testing.T) {
	for i := range 64 {
		terminal := newTerminal(t)
		s, _ := queueSocket(t, terminal, allow, nil)
		// Either kind of frame may be at the head of the queue.
		items := []inputItem{{b: []byte("after")}, {rows: 24, cols: 80}}
		if i%2 == 1 {
			items[0], items[1] = items[1], items[0]
		}
		s.queue <- items[0]
		s.queue <- items[1]
		s.stop(websocket.StatusNormalClosure)
		writeFor(t, s)
		if len(terminal.inputBytes()) != 0 || len(terminal.sizes) != 0 {
			t.Fatal("a frame was applied after stop")
		}
	}
}

type failingTerminal struct {
	*testTerminal
	write, resize error
}

func (f *failingTerminal) Write(b []byte) (int, error) {
	if f.write != nil {
		return 0, f.write
	}
	return f.testTerminal.Write(b)
}
func (f *failingTerminal) Resize(r, c uint16) error {
	if f.resize != nil {
		return f.resize
	}
	return f.testTerminal.Resize(r, c)
}

// countedFailure writes the bytes it is given and still reports an error, as
// an io.Writer may.
type countedFailure struct{ *testTerminal }

func (f *countedFailure) Write(b []byte) (int, error) {
	n, _ := f.testTerminal.Write(b)
	return n, errors.New("write")
}

// Review 167 F6: an error is a failure even when the write counted every byte.
func TestH5WriterErrorWithFullCountEndsTheStream(t *testing.T) {
	terminal := &countedFailure{newTerminal(t)}
	s, codes := queueSocket(t, terminal, allow, nil)
	s.queue <- inputItem{b: []byte("x")}
	s.queue <- inputItem{b: []byte("next")}
	writeFor(t, s)
	wantCode(t, codes, websocket.StatusGoingAway)
	if got := string(terminal.inputBytes()); got != "x" {
		t.Fatalf("the writer went on after a failure: %q", got)
	}
}

// A failed write or resize ends the stream with 1001.
func TestH5WriterErrorsEndTheStream(t *testing.T) {
	for _, c := range []struct {
		terminal *failingTerminal
		item     inputItem
	}{
		{&failingTerminal{testTerminal: newTerminal(t), write: errors.New("write")}, inputItem{b: []byte("x")}},
		{&failingTerminal{testTerminal: newTerminal(t), resize: errors.New("resize")}, inputItem{rows: 24, cols: 80}},
	} {
		s, codes := queueSocket(t, c.terminal, allow, nil)
		s.queue <- c.item
		s.queue <- inputItem{b: []byte("next")}
		writeFor(t, s)
		wantCode(t, codes, websocket.StatusGoingAway)
		if len(c.terminal.inputBytes()) != 0 {
			t.Fatal("the writer went on after a failure")
		}
	}
}
