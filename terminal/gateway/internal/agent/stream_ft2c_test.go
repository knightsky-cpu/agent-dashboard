package agent

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F5: an agent stream ends with the control link it
// was attached under, and pings the hub, so a hub that vanished silently
// never holds one of the agent's stream slots and its tmux attach.

// answerControl keeps reading the hub's end of the control link, so the
// agent's control heartbeat is answered and only the stream is tested.
func answerControl(hc *hubConn) {
	go func() {
		for {
			if _, _, err := hc.c.Read(hc.ctx); err != nil {
				return
			}
		}
	}()
}

// countPings counts the stream heartbeat's pings for one test.
func countPings(t *testing.T) *atomic.Int64 {
	var n atomic.Int64
	hook := func() { n.Add(1) }
	streamPingHook.Store(&hook)
	t.Cleanup(func() { streamPingHook.Store(nil) })
	return &n
}

func TestFT2cStreamEndsWithItsControlLink(t *testing.T) {
	h := startHub(t)
	r, hc, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	hc.c.CloseNow()
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
	closedWithin(t, e, "the control link ended but the PTY stayed open")
}

func quickBeat(c *Config) {
	c.PingInterval, c.PingTimeout, c.PingAllowance = 200*time.Millisecond, 200*time.Millisecond, 800*time.Millisecond
}

func TestFT2cStreamPingsASilentHub(t *testing.T) {
	pings := countPings(t)
	h := startHub(t)
	// Nothing is unacked (the shell is quiet), so the long allowance never
	// applies: the pong may take the timeout only.
	r, hc, hs := attached(t, h, func(c *Config) {
		c.PingInterval, c.PingTimeout, c.PingAllowance = 200*time.Millisecond, 200*time.Millisecond, 5*time.Second
	})
	answerControl(hc)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	// From here the hub reads nothing on the stream: no pong comes back.
	start := time.Now()
	select {
	case <-e.closed:
	case <-time.After(200*time.Millisecond + 200*time.Millisecond + time.Second):
		t.Fatal("a stream to a silent hub stayed open")
	}
	if pings.Load() == 0 {
		t.Fatal("the stream ended without a ping")
	}
	t.Logf("ended %v after the hub went silent", time.Since(start))
}

func TestFT2cStreamKeepsAQuietHealthyHub(t *testing.T) {
	pings := countPings(t)
	h := startHub(t)
	r, hc, hs := attached(t, h, quickBeat)
	answerControl(hc)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	frames := make(chan []byte, 8)
	go func() {
		for {
			_, b, err := hs.c.Read(hs.ctx)
			if err != nil {
				return
			}
			frames <- b
		}
	}()
	select {
	case <-e.closed:
		t.Fatal("a quiet stream to a healthy hub was ended")
	case <-time.After(2 * time.Second):
	}
	if pings.Load() < 3 {
		t.Fatalf("%d pings in 2 s of quiet", pings.Load())
	}
	streamWrite(t, hs, websocket.MessageBinary, []byte("still"))
	select {
	case b := <-frames:
		if string(b) != "still" {
			t.Fatalf("echo %q", b)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no echo")
	}
}

// A hub that reads slowly, acking less often than the ping interval, keeps
// its stream: the ping waits behind the stream's own unacked output, so the
// pong may take the allowance.
func TestFT2cStreamPingWaitsBehindItsOwnOutput(t *testing.T) {
	pings := countPings(t)
	pty := newFloodPTY()
	h := startHubWith(t, hubOpts{buffers: 16 << 10})
	_, hc, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return pty, nil }
		c.PingInterval, c.PingTimeout, c.PingAllowance = 200*time.Millisecond, 100*time.Millisecond, 5*time.Second
	})
	answerControl(hc)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	var got int64
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		_, b, err := hs.c.Read(hs.ctx)
		if err != nil {
			t.Fatalf("the stream of a slow but healthy hub ended after %d bytes: %v", got, err)
		}
		got += int64(len(b))
		if got-hs.acked >= 64<<10 {
			hs.acked = got
			ack(t, hs, got)
		}
		time.Sleep(150 * time.Millisecond)
	}
	if pings.Load() == 0 {
		t.Fatal("no ping while the hub read slowly")
	}
	select {
	case <-pty.closed:
		t.Fatal("the PTY was closed")
	default:
	}
	t.Logf("%d bytes, %d pings", got, pings.Load())
}

// Frames from the hub are progress: a hub that keeps sending is not pinged,
// even while it reads nothing back.
func TestFT2cStreamFramesFromTheHubAreProgress(t *testing.T) {
	pings := countPings(t)
	h := startHub(t)
	r, hc, hs := attached(t, h, quickBeat)
	answerControl(hc)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	for end := time.Now().Add(2 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":25,"cols":80}`))
	}
	select {
	case <-e.closed:
		t.Fatal("a hub that kept sending was taken for gone")
	default:
	}
	if n := pings.Load(); n != 0 {
		t.Fatalf("%d pings to a hub that kept sending", n)
	}
}

// Review 201 F7, the agent leg: with the window full (the hub stopped
// acking) input and resizes still reach the PTY.
type fullPTY struct {
	*floodPTY
	input   chan []byte
	resizes chan [2]uint16
}

func (f fullPTY) Write(b []byte) (int, error) {
	f.input <- append([]byte(nil), b...)
	return len(b), nil
}

func (f fullPTY) Resize(rows, cols uint16) error {
	f.resizes <- [2]uint16{rows, cols}
	return nil
}

func TestFT2cAgentInputAndResizePassAFullWindow(t *testing.T) {
	pty := fullPTY{floodPTY: newFloodPTY(), input: make(chan []byte, 8), resizes: make(chan [2]uint16, 8)}
	h := startHub(t)
	_, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return pty, nil }
	})
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	var got int64
	for got < window {
		_, b, err := hs.c.Read(hs.ctx)
		if err != nil {
			t.Fatal(err)
		}
		got += int64(len(b))
	}
	if got != window {
		t.Fatalf("read %d, want exactly the window", got)
	}
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":30,"cols":90}`))
	streamWrite(t, hs, websocket.MessageBinary, []byte{3}) // Ctrl-C
	select {
	case r := <-pty.resizes:
		if r != [2]uint16{30, 90} {
			t.Fatalf("resize %v", r)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a resize was held behind the full window")
	}
	select {
	case b := <-pty.input:
		if len(b) != 1 || b[0] != 3 {
			t.Fatalf("input %v", b)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("input was held behind the full window")
	}
}

// The stream's heartbeat has returned before its close handshake begins, so
// a ping never cuts that short, and no heartbeat outlives the agent's Run.
func TestFT2cStreamHeartbeatEndsBeforeTheClose(t *testing.T) {
	var exited atomic.Bool
	exit := func() { time.Sleep(300 * time.Millisecond); exited.Store(true) }
	streamBeatExit.Store(&exit)
	t.Cleanup(func() { streamBeatExit.Store(nil) })
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	waitFor(t, r.starts.terms, "PTY start")
	go func() { // the hub answers the close
		for {
			if _, _, err := hs.c.Read(hs.ctx); err != nil {
				return
			}
		}
	}()
	r.stop(t)
	if !exited.Load() {
		t.Fatal("Run returned while the stream's heartbeat was still running")
	}
}
