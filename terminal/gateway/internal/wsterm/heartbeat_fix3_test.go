package wsterm

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/liveness"

	"github.com/coder/websocket"
)

// Review 181 F2: a socket that delivered data since the heartbeat last looked
// is alive, and is not pinged. A ping queued behind a large output burst, or
// behind a write that waits on a reader paused for a moment, is answered too
// late although the phone is healthy; only a socket with no progress for a
// whole interval is pinged, and a failed ping still closes it. These run on
// real loopback connections.

// fix3Buffers sets both socket buffers to size before the connection opens;
// zero leaves the system's own sizes.
func fix3Buffers(size int) func(string, string, syscall.RawConn) error {
	return func(_, _ string, c syscall.RawConn) error {
		if size == 0 {
			return nil
		}
		var err error
		if cerr := c.Control(func(fd uintptr) {
			if err = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF, size); err == nil {
				err = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, size)
			}
		}); cerr != nil {
			return cerr
		}
		return err
	}
}

// fix3Socket serves terminal on a loopback listener with the given socket
// buffers and dials it the same way.
func fix3Socket(t *testing.T, terminal Terminal, buffers int, every, within time.Duration) *websocket.Conn {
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
	bridge, err = New(server.URL, gate)
	if err != nil {
		t.Fatal(err)
	}
	bridge.setHeartbeat(every, within)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := bridge.Shutdown(ctx); err != nil {
			t.Errorf("shutdown: %v", err)
		}
		server.Close()
	})
	dialer := &net.Dialer{Control: fix3Buffers(buffers)}
	client := &http.Client{Transport: &http.Transport{DialContext: dialer.DialContext}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{HTTPClient: client, HTTPHeader: http.Header{"Origin": []string{server.URL}}})
	if err != nil {
		t.Fatal(err)
	}
	c.SetReadLimit(maxMessage)
	t.Cleanup(func() { c.CloseNow() })
	return c
}

// fix3Read reads output frames until the time given, pausing between them.
func fix3Read(t *testing.T, c *websocket.Conn, until time.Time, pause time.Duration, what string) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Until(until)+10*time.Second)
	defer cancel()
	frames := 0
	a := ackerFor(c) // FT2b: the page acks what it reads
	for time.Now().Before(until) {
		if _, _, err := a.read(ctx); err != nil {
			t.Fatalf("%s: the socket was closed after %d frames: %v", what, frames, err)
		}
		frames++
		time.Sleep(pause)
	}
	return frames
}

// Review 181 repro 1: a phone that stops reading for 5.5 s during a burst,
// then reads on. The heartbeat's tick falls just after the pause begins.
// Fixed socket buffers (which turn off the system's autotuning) make the
// burst fill them, so the output write waits on the paused reader.
// FT2 (review 184 F2) changes the interval from 2 s to 7 s: the ping now
// waits on the paused reader too, and it is retried past the library's 5 s
// lock timeout only while an output write completed within the last
// interval. A pause shorter than the interval (15 s in production) keeps the
// socket.
func TestFix3PausedReaderKeepsItsSocket(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	const every = 7 * time.Second
	c := fix3Socket(t, terminal, 128<<10, every, 10*time.Second)
	start := time.Now()
	fix3Read(t, c, start.Add(2*every-200*time.Millisecond), 0, "before the pause")
	time.Sleep(5500 * time.Millisecond)
	if n := fix3Read(t, c, time.Now().Add(2500*time.Millisecond), 0, "after the pause"); n == 0 {
		t.Fatal("no output after the pause")
	}
	if terminal.closed.Load() {
		t.Fatal("the terminal of a paused reader was closed")
	}
}

// Review 181 repro 2: a slow but steady phone, one frame every 400 ms, during
// a burst much larger than the socket buffers. A ping would wait behind the
// output writes for longer than the pong timeout. The kernel lets those
// writes complete in bursts (about 1.6 s apart on a Mac with these buffers),
// so the interval here is well above that, as the real 15 s is.
func TestFix3SlowSteadyReaderKeepsItsSocket(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	const every, within = 4 * time.Second, 500 * time.Millisecond
	c := fix3Socket(t, terminal, 128<<10, every, within)
	if n := fix3Read(t, c, time.Now().Add(2*every+time.Second), 400*time.Millisecond, "slow reader"); n < 15 {
		t.Fatal("frames", n)
	}
	if terminal.closed.Load() {
		t.Fatal("the terminal of a slow reader was closed")
	}
}

// A phone that stops reading entirely is still closed within one interval
// plus the pong timeout of its last progress. FT2 (review 184 F2) changes the
// bound: output was flowing when the ping began, so its pong may take up to
// liveness.Allowance.
func TestFix3StoppedReaderIsClosed(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	const every, within = 500 * time.Millisecond, 500 * time.Millisecond
	c := fix3Socket(t, terminal, 128<<10, every, within)
	fix3Read(t, c, time.Now().Add(300*time.Millisecond), 0, "before the stop")
	stopped := time.Now()
	for !terminal.closed.Load() {
		if time.Since(stopped) > every+liveness.Allowance+time.Second {
			t.Fatal("a reader that stopped was not closed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if d := time.Since(stopped); d < every {
		t.Fatalf("closed %v after the stop, before an interval passed", d)
	}
}

// Frames read from the phone are progress too: a phone that types all the
// time keeps its socket although it reads nothing, so answers no ping.
func TestFix3TypingClientKeepsItsSocket(t *testing.T) {
	terminal := newQuietTerminal()
	c := fix3Socket(t, terminal, 0, 50*time.Millisecond, 150*time.Millisecond)
	ctx := testContext(t)
	for end := time.Now().Add(time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if err := c.Write(ctx, websocket.MessageBinary, []byte("x")); err != nil {
			t.Fatal("the socket was closed:", err)
		}
	}
	select {
	case <-terminal.closed:
		t.Fatal("a typing phone lost its terminal")
	default:
	}
}
