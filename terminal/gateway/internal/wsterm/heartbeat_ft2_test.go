package wsterm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Pass FT2, review 184 F1 and F2, on real loopback connections. Only what the
// phone sent is progress: a frame read from it, or a pong. A completed output
// write proves only that the kernel (or the tailscale serve proxy) took the
// bytes. While output is flowing, a ping may wait up to the allowance for its
// pong.

func (b *Bridge) setAllowance(allowance time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pongAllowance = allowance
}

// ft2Socket serves terminal with the given heartbeat (zero values keep the
// production ones) and system socket buffers, and dials it.
func ft2Socket(t *testing.T, terminal Terminal, every, within, allowance time.Duration) *websocket.Conn {
	t.Helper()
	gate := &testGate{}
	gate.valid.Store(true)
	var bridge *Bridge
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridge.Handler("session-a", terminal).ServeHTTP(w, r)
	}))
	var err error
	bridge, err = New(server.URL, gate)
	if err != nil {
		t.Fatal(err)
	}
	if every != 0 {
		bridge.setHeartbeat(every, within)
	}
	if allowance != 0 {
		bridge.setAllowance(allowance)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := bridge.Shutdown(ctx); err != nil {
			t.Errorf("shutdown: %v", err)
		}
		server.Close()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{server.URL}}})
	if err != nil {
		t.Fatal(err)
	}
	c.SetReadLimit(maxMessage)
	t.Cleanup(func() { c.CloseNow() })
	return c
}

// dripTerminal prints a few bytes every 50 ms until it is closed: output far
// too small to fill any socket buffer.
type dripTerminal struct {
	closed atomic.Bool
	done   chan struct{}
}

func newDripTerminal() *dripTerminal { return &dripTerminal{done: make(chan struct{})} }

func (d *dripTerminal) Read(b []byte) (int, error) {
	select {
	case <-d.done:
		return 0, context.Canceled
	case <-time.After(50 * time.Millisecond):
	}
	return copy(b, "tick\r\n"), nil
}
func (d *dripTerminal) Write(b []byte) (int, error) { return len(b), nil }
func (d *dripTerminal) Resize(uint16, uint16) error { return nil }
func (d *dripTerminal) Close() error {
	if d.closed.CompareAndSwap(false, true) {
		close(d.done)
	}
	return nil
}

// closedWithin waits for the terminal to close and reports how long it took.
func closedWithin(closed func() bool, limit time.Duration) (time.Duration, bool) {
	start := time.Now()
	for !closed() {
		if time.Since(start) > limit {
			return time.Since(start), false
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(start), true
}

// 184 F1: a phone that stopped reading while its socket stays open, with
// output so small that the send buffer never fills. Every output write
// completes, which once counted as progress and kept the socket open for
// good. It is closed within one interval plus the pong timeout. (The
// allowance is set to the pong timeout here, so this test measures only
// item 1; the allowance has its own tests below.)
func TestFT2DripToAStoppedReaderIsClosed(t *testing.T) {
	terminal := newDripTerminal()
	const every, within = 500 * time.Millisecond, 500 * time.Millisecond
	ft2Socket(t, terminal, every, within, within) // never read: no pong
	d, ok := closedWithin(terminal.closed.Load, every+within+time.Second)
	if !ok {
		t.Fatal("a phone that stopped reading kept its socket while output dripped to it")
	}
	if d < every {
		t.Fatal("closed after", d, "before an interval passed")
	}
}

// The same phone with the production allowance: output is flowing, so the
// ping waits up to the allowance, and no longer.
func TestFT2DripToAStoppedReaderIsClosedWithinTheAllowance(t *testing.T) {
	terminal := newDripTerminal()
	const every, within, allowance = 500 * time.Millisecond, 500 * time.Millisecond, 3 * time.Second
	ft2Socket(t, terminal, every, within, allowance)
	d, ok := closedWithin(terminal.closed.Load, every+allowance+time.Second)
	if !ok {
		t.Fatal("not closed within the allowance")
	}
	if d < allowance {
		t.Fatal("closed after", d, "before the allowance ran out")
	}
}

// ft2Pace reads output at rate bytes a second until the time given, and
// reports the bytes read; a read error fails the test.
func ft2Pace(t *testing.T, c *websocket.Conn, rate int, until time.Time, what string) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Until(until)+30*time.Second)
	defer cancel()
	start, total := time.Now(), 0
	a := ackerFor(c) // FT2b: the page acks what it reads
	for time.Now().Before(until) {
		_, b, err := a.read(ctx)
		if err != nil {
			t.Fatalf("%s: closed after %d bytes in %v: %v", what, total, time.Since(start), err)
		}
		total += len(b)
		if wait := time.Until(start.Add(time.Duration(total) * time.Second / time.Duration(rate))); wait > 0 {
			time.Sleep(wait)
		}
	}
	return total
}

// 184 F2: a healthy slow phone reading 64 KB/s through a long burst, at the
// production intervals (15 s / 10 s) and the system's own socket buffers.
// Its ping queues behind the output; the allowance lets the pong come.
func TestFT2SlowSteadyReaderKeepsItsSocketAtProductionIntervals(t *testing.T) {
	t.Parallel()
	terminal := &floodTerminal{total: 1 << 50}
	c := ft2Socket(t, terminal, 0, 0, 0)
	n := ft2Pace(t, c, 64<<10, time.Now().Add(48*time.Second), "slow reader")
	if terminal.closed.Load() {
		t.Fatal("the terminal of a slow reader was closed")
	}
	if n < 40*64<<10 {
		t.Fatal("read only", n)
	}
}

// 184 F2: a phone that stops reading in mid-burst is closed within one
// interval plus the allowance (and one second) of the stop.
func TestFT2ReaderThatStopsMidBurstIsClosed(t *testing.T) {
	t.Parallel()
	terminal := &floodTerminal{total: 1 << 50}
	c := ft2Socket(t, terminal, 0, 0, 0)
	ft2Pace(t, c, 64<<10, time.Now().Add(3*time.Second), "before the stop")
	if _, ok := closedWithin(terminal.closed.Load, PingInterval+30*time.Second+time.Second); !ok {
		t.Fatal("a phone that stopped reading in mid-burst kept its socket")
	}
}
