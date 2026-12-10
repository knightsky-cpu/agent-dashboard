package agent

import (
	"context"
	"errors"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// Pass H5t: the agent's stream pipe and heartbeat (reviews 149 and 152).

// h5tGate attaches lab-term-1 with a gateTerminal as its PTY; the gate is
// opened at cleanup so no writer outlives the test.
func h5tGate(t *testing.T, h *fakeHub, g *gateTerminal) (*running, *hubConn, *hubStream) {
	t.Helper()
	r, hc, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return g, nil }
	})
	var once sync.Once
	g.open = func() { once.Do(func() { close(g.release) }) }
	t.Cleanup(g.open)
	return r, hc, hs
}

// Review 152 F1: a frame the protocol refuses is closed with 1008 and the
// full close window, with the heartbeat stopped first.
func TestH5RefusedFrameKeepsCloseWindow(t *testing.T) {
	h, peers := h5tPeerHub(t)
	r := runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = 30*time.Millisecond, 60*time.Millisecond })
	p := waitFor(t, peers, "raw peer")
	p.mu.Lock()
	p.pong, p.delay = false, 400*time.Millisecond
	p.mu.Unlock()
	h5tPingOut(t, p)
	if err := h5tWriteFrame(p.raw, 2, []byte("x")); err != nil { // binary: refused
		t.Fatal(err)
	}
	if code := waitFor(t, p.closes, "the agent's close"); code != uint16(websocket.StatusPolicyViolation) {
		t.Fatal("close code", code)
	}
	time.Sleep(600 * time.Millisecond)
	if h5tLogged(r, "did not answer a ping") {
		t.Fatal("a ping timeout was logged during the refusal's close")
	}
}

// Review 152 F2: a resize after the first goes through the queue, behind
// the input before it; it never reaches the PTY ahead of that input.
func TestH5ResizeWaitsBehindInput(t *testing.T) {
	h := startHub(t)
	g := newGate()
	_, _, hs := h5tGate(t, h, g)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	streamWrite(t, hs, websocket.MessageBinary, []byte("a"))
	waitFor(t, g.writes, "PTY write")
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":50,"cols":200}`))
	time.Sleep(100 * time.Millisecond)
	g.mu.Lock()
	early := len(g.sizes)
	g.mu.Unlock()
	if early != 0 {
		t.Fatal("a resize reached the PTY ahead of the input queued before it")
	}
	g.open()
	deadline := time.Now().Add(5 * time.Second)
	for {
		g.mu.Lock()
		sizes := append([][2]uint16(nil), g.sizes...)
		g.mu.Unlock()
		if reflect.DeepEqual(sizes, [][2]uint16{{50, 200}}) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("resize", sizes)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Review 152 F3: a PTY resize or write that fails, writes nothing, or claims
// more than it was given ends the stream (going away).
func TestH5PTYErrorsEndStream(t *testing.T) {
	for name, c := range map[string]struct {
		resize error
		result func([]byte) (int, error)
		frame  []byte
		text   bool
	}{
		"resize error": {resize: errors.New("bad size"), frame: []byte(`{"type":"resize","rows":30,"cols":90}`), text: true},
		"write error":  {result: func([]byte) (int, error) { return 0, errors.New("io") }, frame: []byte("x")},
		"wrote none":   {result: func([]byte) (int, error) { return 0, nil }, frame: []byte("x")},
		"wrote more":   {result: func(b []byte) (int, error) { return len(b) + 1, nil }, frame: []byte("x")},
		"short error":  {result: func(b []byte) (int, error) { return 1, errors.New("io") }, frame: []byte("xy")},
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			g := newGate()
			g.resize, g.result = c.resize, c.result
			r, _, hs := h5tGate(t, h, g)
			g.open()
			streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
			kind := websocket.MessageBinary
			if c.text {
				kind = websocket.MessageText
			}
			streamWrite(t, hs, kind, c.frame)
			if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
				t.Fatal("close code", code)
			}
			slotsFree(t, r.agent, 5*time.Second)
		})
	}
}

// Review 152 F4: the input bound is exact: maxQueued bytes may wait on a PTY
// that is not draining, one byte more ends the stream. The bounds themselves
// are the lead's A3 decision: 1 MiB or 1024 frames.
func TestH5InputByteBoundExact(t *testing.T) {
	if maxQueued != 1<<20 || maxQueuedFrames != 1024 {
		t.Fatal("input bounds", maxQueued, maxQueuedFrames)
	}
	h := startHub(t)
	g := newGate()
	_, _, hs := h5tGate(t, h, g)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	frame := make([]byte, 32<<10)
	streamWrite(t, hs, websocket.MessageBinary, frame)
	waitFor(t, g.writes, "PTY write") // the first frame is being written, and still counts
	for range maxQueued/len(frame) - 1 {
		streamWrite(t, hs, websocket.MessageBinary, frame)
	}
	// Still open: the stream ending closes the PTY. (A timed-out hub Read
	// would close the socket itself, so the PTY is watched instead.)
	time.Sleep(300 * time.Millisecond)
	select {
	case <-g.closed:
		t.Fatal("exactly maxQueued bytes ended the stream")
	default:
	}
	streamWrite(t, hs, websocket.MessageBinary, []byte("1"))
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
}

// Review 152 F4: the frame bound is exact too: one frame in the writer and
// maxQueuedFrames waiting; one more ends the stream.
func TestH5InputFrameBoundExact(t *testing.T) {
	h := startHub(t)
	g := newGate()
	_, _, hs := h5tGate(t, h, g)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	streamWrite(t, hs, websocket.MessageBinary, []byte("k"))
	waitFor(t, g.writes, "PTY write")
	for range maxQueuedFrames {
		streamWrite(t, hs, websocket.MessageBinary, []byte("k"))
	}
	// Still open: the stream ending closes the PTY. (A timed-out hub Read
	// would close the socket itself, so the PTY is watched instead.)
	time.Sleep(300 * time.Millisecond)
	select {
	case <-g.closed:
		t.Fatal("exactly maxQueuedFrames waiting frames ended the stream")
	default:
	}
	streamWrite(t, hs, websocket.MessageBinary, []byte("k"))
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
}

// Review 149: SIGTERM (Run's context ending) while a stream's PTY has stopped
// draining still stops the agent within its bound and closes the PTY.
func TestH5StopWithStalledStream(t *testing.T) {
	h := startHub(t)
	stuck := newStuck()
	r, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return stuck, nil }
	})
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	frame := make([]byte, 32<<10)
	for range 8 {
		streamWrite(t, hs, websocket.MessageBinary, frame)
	}
	time.Sleep(100 * time.Millisecond) // the writer is blocked in the PTY
	stopWithin(t, r, 3*time.Second)
	select {
	case <-stuck.closed:
	default:
		t.Fatal("the stalled PTY was left open")
	}
	if len(r.agent.slots) != 0 {
		t.Fatal("a stream slot outlived Run")
	}
}

// Review 149: streams held from an earlier control connection still count:
// after a reconnect the cap is the same, and no stream is dialled over it.
func TestH5StreamCapAcrossReconnects(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	for i := range maxStreams {
		send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "a" + string(rune('a'+i)), Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
		waitFor(t, h.streams, "stream")
		if res := receive(t, hc); res.Error != "" {
			t.Fatalf("attach %d: %+v", i, res)
		}
	}
	hc.c.CloseNow()
	hc = waitFor(t, h.controls, "control connection after the drop")
	dials := streamDials(h)
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "over", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
	if res := receive(t, hc); res.ID != "over" || res.Error != "limit" {
		t.Fatalf("over the cap after a reconnect: %+v", res)
	}
	if streamDials(h) != dials {
		t.Fatal("dialled a stream over the cap")
	}
	stopWithin(t, r, 3*time.Second)
}

// Review 152 F5: Run returns only once its heartbeat has returned, even a
// heartbeat slow to finish (the test seam makes it slow).
func TestH5NoHeartbeatAfterRun(t *testing.T) {
	h, peers := h5tPeerHub(t)
	r := runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = 5*time.Millisecond, time.Second })
	var exited atomic.Bool
	waitFor(t, peers, "raw peer") // it answers pings and the close at once
	exit := func() { time.Sleep(300 * time.Millisecond); exited.Store(true) }
	r.agent.beatExit.Store(&exit)
	time.Sleep(50 * time.Millisecond)
	r.stop(t)
	if !exited.Load() {
		t.Fatal("Run returned before its heartbeat did")
	}
	buf := make([]byte, 1<<20)
	if s := string(buf[:runtime.Stack(buf, true)]); strings.Contains(s, "(*Agent).heartbeat") {
		t.Fatal("a heartbeat outlived Run")
	}
}

// Review 165 F9: a resize that finds the frame queue full ends the stream
// (going away); it is never silently dropped.
func TestH5ResizeAtFullQueueEndsStream(t *testing.T) {
	h := startHub(t)
	g := newGate()
	_, _, hs := h5tGate(t, h, g)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	streamWrite(t, hs, websocket.MessageBinary, []byte("k"))
	waitFor(t, g.writes, "PTY write")
	for range maxQueuedFrames {
		streamWrite(t, hs, websocket.MessageBinary, []byte("k"))
	}
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":30,"cols":90}`))
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
}
