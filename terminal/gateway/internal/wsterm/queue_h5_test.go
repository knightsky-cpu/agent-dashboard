package wsterm

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Pass H5a: readInput no longer writes to the PTY itself. Input and resizes go,
// in order, through a bounded queue (1 MiB or 1024 frames, as the agent's A3)
// to one writer; a full queue ends the stream with 1001 (the lead's A3 decision).

// stallTerminal blocks every Write until released or closed, like a PTY whose
// program has stopped reading its input.
type stallTerminal struct {
	*testTerminal
	release chan struct{}
	closed  chan struct{}
	once    sync.Once
	mu      sync.Mutex
	events  []string
	writes  chan struct{}
}

func newStall(t *testing.T) *stallTerminal {
	return &stallTerminal{testTerminal: newTerminal(t), release: make(chan struct{}), closed: make(chan struct{}), writes: make(chan struct{}, 4096)}
}
func (f *stallTerminal) Write(b []byte) (int, error) {
	f.writes <- struct{}{}
	select {
	case <-f.release:
	case <-f.closed:
		return 0, errors.New("closed")
	}
	f.mu.Lock()
	f.events = append(f.events, "w:"+string(b))
	f.mu.Unlock()
	return len(b), nil
}
func (f *stallTerminal) Resize(rows, cols uint16) error {
	f.mu.Lock()
	f.events = append(f.events, "r")
	f.mu.Unlock()
	return f.testTerminal.Resize(rows, cols)
}
func (f *stallTerminal) Close() error {
	f.once.Do(func() { close(f.closed) })
	return f.testTerminal.Close()
}
func (f *stallTerminal) log() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.events...)
}

// A PTY that stops reading must not stop the socket being read: the stream
// ends, with 1001, once its input queue is full.
func TestH5StalledPTYEndsStreamWhenQueueFills(t *testing.T) {
	terminal := newStall(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// One frame is taken by the stalled writer; 1024 fill the queue; one more is refused.
	for i := 0; i < 1+maxQueuedFramesForTest+1; i++ {
		if err := c.Write(ctx, websocket.MessageBinary, []byte{'x'}); err != nil {
			break
		}
	}
	_, _, err := c.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusGoingAway {
		t.Fatalf("close = %v; want 1001", err)
	}
	select {
	case <-terminal.closed:
	case <-time.After(time.Second):
		t.Fatal("the stalled PTY was not closed")
	}
	if got := terminal.log(); len(got) != 0 {
		t.Fatal("stalled writes completed", got)
	}
}

// The queue's frame bound is that of the agent's A3.
const maxQueuedFramesForTest = 1024

// A resize behind stalled input waits its turn: order is kept.
func TestH5ResizeWaitsBehindQueuedInput(t *testing.T) {
	terminal := newStall(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	ctx := testContext(t)
	var once sync.Once
	release := func() { once.Do(func() { close(terminal.release) }) }
	t.Cleanup(release)
	if err := c.Write(ctx, websocket.MessageBinary, []byte("a")); err != nil {
		t.Fatal(err)
	}
	<-terminal.writes
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":30,"cols":90}`)); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("b")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if got := terminal.log(); len(got) != 0 {
		t.Fatal("a later frame passed the stalled write", got)
	}
	release()
	deadline := time.Now().Add(2 * time.Second)
	for len(terminal.log()) < 3 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := terminal.log(); len(got) != 3 || got[0] != "w:a" || got[1] != "r" || got[2] != "w:b" {
		t.Fatal("order", got)
	}
}
