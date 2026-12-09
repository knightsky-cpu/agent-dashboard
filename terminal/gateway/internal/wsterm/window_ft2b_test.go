package wsterm

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Pass FT2b, review 198 F1: application flow control. The page acks the
// output it has received ({"type":"ack","bytes":N}, N cumulative, at least
// every 64 KiB); the hub never has more than 256 KiB of output written beyond
// the last ack, and stops reading the shell's output while the window is
// full. So the heartbeat's ping never queues behind more than 256 KiB,
// however large the kernel's (or a proxy's) buffers grow.

// ft2bAcker reads output as the page does, acking every 64 KiB.
type ft2bAcker struct {
	c         *websocket.Conn
	got, sent int64
}

func (a *ft2bAcker) ack(ctx context.Context, n int64) error {
	return a.c.Write(ctx, websocket.MessageText, []byte(`{"type":"ack","bytes":`+strconv.FormatInt(n, 10)+`}`))
}

func (a *ft2bAcker) read(ctx context.Context) (websocket.MessageType, []byte, error) {
	kind, b, err := a.c.Read(ctx)
	if err != nil {
		return kind, b, err
	}
	if kind == websocket.MessageBinary {
		a.got += int64(len(b))
		if a.got-a.sent >= 64<<10 {
			a.sent = a.got
			if err := a.ack(ctx, a.got); err != nil {
				return kind, b, err
			}
		}
	}
	return kind, b, err
}

// 198 F1 on macOS: both socket buffers fixed large before connecting (as
// Linux autotunes them), production intervals, a healthy phone reading 64
// KB/s and acking. Without the window the ping queued behind megabytes and
// the phone was closed at 45 s.
func TestFT2bSlowReaderWithLargeBuffersKeepsItsSocket(t *testing.T) {
	t.Parallel()
	terminal := &floodTerminal{total: 1 << 50}
	c := fix3Socket(t, terminal, 4<<20, PingInterval, PingTimeout)
	a := &ft2bAcker{c: c}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	start := time.Now()
	for time.Since(start) < 48*time.Second {
		if _, _, err := a.read(ctx); err != nil {
			t.Fatalf("closed after %d bytes in %v: %v", a.got, time.Since(start), err)
		}
		if wait := time.Until(start.Add(time.Duration(a.got) * time.Second / (64 << 10))); wait > 0 {
			time.Sleep(wait)
		}
	}
	if terminal.closed.Load() {
		t.Fatal("the terminal of a slow reader was closed")
	}
}

// ft2bSocket is fix3Socket with the pong allowance set as well.
func ft2bSocket(t *testing.T, terminal Terminal, buffers int, every, within, allowance time.Duration) *websocket.Conn {
	t.Helper()
	c, _ := ft2cSocket(t, terminal, buffers, every, within, allowance)
	return c
}

// ft2cSocket is ft2bSocket that also returns the bridge (FT2c: its ping count).
func ft2cSocket(t *testing.T, terminal Terminal, buffers int, every, within, allowance time.Duration) (*websocket.Conn, *Bridge) {
	t.Helper()
	gate := &testGate{}
	gate.valid.Store(true)
	var bridge *Bridge
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridge.Handler("session-a", terminal).ServeHTTP(w, r)
	}))
	listener, err := (&net.ListenConfig{Control: fix3Buffers(buffers)}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener.Close()
	server.Listener = listener
	server.Start()
	if bridge, err = New(server.URL, gate); err != nil {
		t.Fatal(err)
	}
	bridge.setHeartbeat(every, within)
	bridge.setAllowance(allowance)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = bridge.Shutdown(ctx)
		server.Close()
	})
	dialer := &net.Dialer{Control: fix3Buffers(buffers)}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{HTTPClient: &http.Client{Transport: &http.Transport{DialContext: dialer.DialContext}}, HTTPHeader: http.Header{"Origin": []string{server.URL}}})
	if err != nil {
		t.Fatal(err)
	}
	c.SetReadLimit(maxMessage)
	t.Cleanup(func() { c.CloseNow() })
	return c, bridge
}

// The window bounds what queues ahead of a ping. This phone acks every 64
// KiB, as the page does, but reads at 56 KB/s, so its acks come less often
// than the 1 s interval and it is pinged after each. With at most 256 KiB
// (4.6 s here) ahead of the ping, its pong comes within the allowance;
// without the window, megabytes sit in the large socket buffers ahead of it.
// FT2c: the allowance is 8 s (was 5 s, which left 0.4 s for timer jitter),
// and it is granted whenever output is unacked (review 201 F1).
func TestFT2bPingQueuesBehindAtMostTheWindow(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	c, bridge := ft2cSocket(t, terminal, 4<<20, time.Second, 500*time.Millisecond, 8*time.Second)
	a := &ft2bAcker{c: c}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	const rate = 56 << 10
	start := time.Now()
	for time.Since(start) < 15*time.Second {
		if _, _, err := a.read(ctx); err != nil {
			t.Fatalf("closed after %d bytes in %v: %v", a.got, time.Since(start), err)
		}
		if wait := time.Until(start.Add(time.Duration(a.got) * time.Second / rate)); wait > 0 {
			time.Sleep(wait)
		}
	}
	if terminal.closed.Load() {
		t.Fatal("closed")
	}
	// FT2c, review 201 F7: its acks come less often than the interval, so
	// the heartbeat really pinged it, behind unacked output.
	if n := bridge.pings.Load(); n < 2 { // about one per 5 s: each pong waits behind the window
		t.Fatalf("%d pings in 15 s", n)
	}
	t.Logf("%d bytes, %d pings", a.got, bridge.pings.Load())
}

// The window: a phone that reads nothing and acks nothing gets at most 256
// KiB written, and the shell's output is not read much beyond that (back-
// pressure into tmux), however large the socket buffers.
func TestFT2bWindowBoundsOutputInFlight(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	_ = fix3Socket(t, terminal, 4<<20, time.Hour, time.Hour)
	time.Sleep(time.Second)
	// 256 KiB written, plus what the writer holds (one 64 KiB message) and
	// the reader's chunks (16 KiB each) on their way.
	if n := terminal.count.Load(); n < 256<<10 || n > 256<<10+64<<10+3*16<<10 {
		t.Fatalf("read %d bytes of output for a phone that acked nothing", n)
	}
}

// Acks open the window again: a phone that acks reads on and on.
func TestFT2bAcksKeepOutputFlowing(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	c := fix3Socket(t, terminal, 4<<20, time.Hour, time.Hour)
	a := &ft2bAcker{c: c}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for a.got < 8<<20 {
		if _, _, err := a.read(ctx); err != nil {
			t.Fatalf("after %d bytes: %v", a.got, err)
		}
	}
}

// The window holds output back until an ack: then the next window goes out.
func TestFT2bAnAckReleasesTheNextWindow(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	c := fix3Socket(t, terminal, 4<<20, time.Hour, time.Hour)
	a := &ft2bAcker{c: c}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	var got atomic.Int64
	go func() {
		for {
			_, b, err := c.Read(ctx)
			if err != nil {
				return
			}
			got.Add(int64(len(b)))
		}
	}()
	time.Sleep(time.Second)
	first := got.Load()
	if first == 0 || first > Window {
		t.Fatalf("got %d before any ack", first)
	}
	if err := a.ack(ctx, first); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	if second := got.Load(); second <= first || second > first+Window {
		t.Fatalf("got %d after an ack of %d", second, first)
	}
}

// An ack is a frame read from the phone: progress, as any frame is. A phone
// that acks what it has but answers no ping keeps its socket.
func TestFT2bAcksAreProgress(t *testing.T) {
	terminal := newQuietTerminal()
	c := fix3Socket(t, terminal, 0, 50*time.Millisecond, 150*time.Millisecond)
	a := &ft2bAcker{c: c}
	ctx := testContext(t)
	for end := time.Now().Add(time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if err := a.ack(ctx, 0); err != nil {
			t.Fatal("the socket was closed:", err)
		}
	}
	select {
	case <-terminal.closed:
		t.Fatal("an acking phone lost its terminal")
	default:
	}
}

// Acks that are malformed, beyond the bytes sent, or decreasing close the
// socket (policy violation); none of them reaches the terminal.
func TestFT2bBadAcksCloseTheSocket(t *testing.T) {
	for name, c := range map[string]struct {
		read  int64 // output to read first
		first string
		bad   string
	}{
		"no bytes":         {bad: `{"type":"ack"}`},
		"negative":         {bad: `{"type":"ack","bytes":-1}`},
		"fraction":         {bad: `{"type":"ack","bytes":1.5}`},
		"exponent":         {bad: `{"type":"ack","bytes":1e3}`},
		"string":           {bad: `{"type":"ack","bytes":"1"}`},
		"null":             {bad: `{"type":"ack","bytes":null}`},
		"too large":        {bad: `{"type":"ack","bytes":18446744073709551616}`},
		"above int64":      {bad: `{"type":"ack","bytes":9223372036854775808}`},
		"extra field":      {bad: `{"type":"ack","bytes":0,"x":1}`},
		"with rows":        {bad: `{"type":"ack","bytes":0,"rows":1,"cols":1}`},
		"rows only":        {bad: `{"type":"ack","bytes":0,"rows":1}`}, // FT2c, review 201 F6 (M36)
		"cols only":        {bad: `{"type":"ack","bytes":0,"cols":1}`}, // FT2c, review 201 F6 (M33)
		"two values":       {bad: `{"type":"ack","bytes":0}{}`},
		"resize and bytes": {bad: `{"type":"resize","rows":24,"cols":80,"bytes":0}`},
		"beyond sent":      {bad: `{"type":"ack","bytes":1}`},
		"beyond what came": {read: 1000, bad: `{"type":"ack","bytes":` + strconv.Itoa(256<<10+1) + `}`},
		"decreasing":       {read: 1000, first: `{"type":"ack","bytes":1000}`, bad: `{"type":"ack","bytes":999}`},
	} {
		t.Run(name, func(t *testing.T) {
			var terminal Terminal
			var output *floodTerminal
			quiet := newQuietTerminal()
			terminal = quiet
			if c.read > 0 {
				output = &floodTerminal{total: 1 << 50}
				terminal = output
			}
			conn := fix3Socket(t, terminal, 0, time.Hour, time.Hour)
			ctx := testContext(t)
			for got := int64(0); got < c.read; {
				_, b, err := conn.Read(ctx)
				if err != nil {
					t.Fatal(err)
				}
				got += int64(len(b))
			}
			for _, msg := range []string{c.first, c.bad} {
				if msg != "" {
					if err := conn.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
						t.Fatal(err)
					}
				}
			}
			for {
				_, _, err := conn.Read(ctx)
				if err != nil {
					if code := websocket.CloseStatus(err); code != websocket.StatusPolicyViolation {
						t.Fatalf("closed with %v (%v)", code, err)
					}
					break
				}
			}
			if output == nil {
				select {
				case in := <-quiet.inputs:
					t.Fatalf("an ack reached the terminal: %q", in)
				default:
				}
			}
		})
	}
}

// A repeated ack (the same count again) is not a decrease.
func TestFT2bRepeatedAckIsFine(t *testing.T) {
	terminal := newQuietTerminal()
	c := fix3Socket(t, terminal, 0, time.Hour, time.Hour)
	a := &ft2bAcker{c: c}
	ctx := testContext(t)
	for range 3 {
		if err := a.ack(ctx, 0); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	select {
	case in := <-terminal.inputs:
		if string(in) != "x" {
			t.Fatal(string(in))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the socket stopped after repeated acks")
	}
}

// deliveredTerminal counts what the bridge says it has written on to the
// phone (agents.Stream acks its agent from this).
type deliveredTerminal struct {
	*floodTerminal
	delivered atomic.Int64
}

func (d *deliveredTerminal) Delivered(n int) { d.delivered.Add(int64(n)) }

// After each output write to the phone the terminal is told how many bytes
// went out, in total exactly what the phone received.
func TestFT2bTerminalIsToldWhatWasDelivered(t *testing.T) {
	terminal := &deliveredTerminal{floodTerminal: &floodTerminal{total: 3 << 20}}
	c := fix3Socket(t, terminal, 0, time.Hour, time.Hour)
	a := &ft2bAcker{c: c}
	ctx := testContext(t)
	for a.got < 3<<20 {
		if _, _, err := a.read(ctx); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(2 * time.Second)
	for terminal.delivered.Load() != 3<<20 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := terminal.delivered.Load(); got != 3<<20 {
		t.Fatal("delivered", got)
	}
}

// resizeMessage keeps the older tests' view of a resize control: since FT2b
// the bridge reads every control through controlMessage.
func resizeMessage(data []byte) (uint16, uint16, error) {
	c, err := controlMessage(data)
	if err == nil && c.ack {
		err = errors.New("an ack, not a resize")
	}
	return c.rows, c.cols, err
}

var ackers sync.Map // *websocket.Conn: *ft2bAcker

// ackerFor is the one acker of a connection: acks are cumulative per socket.
func ackerFor(c *websocket.Conn) *ft2bAcker {
	a, _ := ackers.LoadOrStore(c, &ft2bAcker{c: c})
	return a.(*ft2bAcker)
}
