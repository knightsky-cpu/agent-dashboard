package agents

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/liveness"

	"github.com/coder/websocket"
)

// Review 181 F2, the hub side of a stream: a stream that delivered data since
// the heartbeat last looked (a frame read from the agent, or a write to it
// that completed) is alive and is not pinged. Here the hub sends a large
// paste to an agent whose terminal reads it slowly, or pauses for a moment:
// a ping would wait behind the paste for longer than the pong timeout. These
// run on real loopback connections, with fixed socket buffers (which turn
// off the system's autotuning) so the paste fills them.

func fix3Buffers(size int) func(string, string, syscall.RawConn) error {
	return func(_, _ string, c syscall.RawConn) error {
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

// fix3Agent is the agent's end of one stream: it reads the hub's input when
// told to, and counts the bytes.
type fix3Agent struct {
	pause atomic.Int64 // nanoseconds to sleep after each frame
	stop  atomic.Bool  // stop reading for good
	until atomic.Int64 // unix nanoseconds: read nothing before
	read  atomic.Int64
}

// fix3Stream is a hub Stream on a real loopback socket to a fix3Agent, with
// the bridge's output loop waiting in Read as it does while the agent is quiet.
func fix3Stream(t *testing.T) (*Stream, *fix3Agent, *websocket.Conn) {
	t.Helper()
	agent := &fix3Agent{}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
		if err != nil {
			return
		}
		defer c.CloseNow()
		c.SetReadLimit(1 << 20)
		for {
			for time.Now().UnixNano() < agent.until.Load() || agent.stop.Load() {
				time.Sleep(5 * time.Millisecond)
			}
			_, b, err := c.Read(r.Context())
			if err != nil {
				return
			}
			agent.read.Add(int64(len(b)))
			time.Sleep(time.Duration(agent.pause.Load()))
		}
	}))
	listener, err := (&net.ListenConfig{Control: fix3Buffers(128 << 10)}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener.Close()
	server.Listener = listener
	server.Start()
	t.Cleanup(server.Close)
	dialer := &net.Dialer{Control: fix3Buffers(128 << 10)}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{DialContext: dialer.DialContext}}, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		t.Fatal(err)
	}
	s := fixStream(t, c)
	go func() { _, _ = s.Read(make([]byte, 64)) }()
	return s, agent, c
}

// fix3Paste writes 64 KiB input frames to the agent until the stream ends.
func fix3Paste(s *Stream) {
	b := make([]byte, 64<<10)
	for {
		if _, err := s.Write(b); err != nil {
			return
		}
	}
}

// Review 181 repro 2 on a stream: one 64 KiB frame read every 400 ms.
func TestFix3SlowSteadyAgentKeepsItsStream(t *testing.T) {
	s, agent, c := fix3Stream(t)
	agent.pause.Store(int64(400 * time.Millisecond))
	const every = 4 * time.Second
	go fix3Paste(s)
	go s.Heartbeat(c.Ping, every, 500*time.Millisecond)
	if ended(s, 2*every+time.Second) {
		t.Fatal("the stream of a slow but steady agent was ended after", agent.read.Load(), "bytes")
	}
	if agent.read.Load() < 15*64<<10 {
		t.Fatal("the agent read only", agent.read.Load())
	}
}

// Review 181 repro 1 on a stream: the agent's terminal stops reading for
// 5.5 s, then reads on. The heartbeat's tick falls just after the pause
// begins. FT2 (review 184 F2) changes the interval from 2 s to 7 s: the ping
// now waits on the paused agent too, and it is retried past the library's
// 5 s lock timeout only while an input write completed within the last
// interval. A pause shorter than the interval (15 s in production) keeps the
// stream.
func TestFix3PausedAgentKeepsItsStream(t *testing.T) {
	s, agent, c := fix3Stream(t)
	const every = 7 * time.Second
	go fix3Paste(s)
	go s.Heartbeat(c.Ping, every, 10*time.Second)
	time.Sleep(2*every - 200*time.Millisecond)
	agent.until.Store(time.Now().Add(5500 * time.Millisecond).UnixNano())
	if ended(s, 5500*time.Millisecond) {
		t.Fatal("the stream was ended during the pause")
	}
	before := agent.read.Load()
	if ended(s, 2500*time.Millisecond) {
		t.Fatal("the stream was ended after the pause")
	}
	if agent.read.Load() == before {
		t.Fatal("the agent read nothing after the pause")
	}
}

// An agent that stops reading entirely still loses the stream, within one
// interval plus the pong timeout of its last progress. FT2 (review 184 F2)
// changes the bound: input was flowing when the ping began, so its pong may
// take up to liveness.Allowance.
func TestFix3StoppedAgentLosesItsStream(t *testing.T) {
	s, agent, c := fix3Stream(t)
	const every, within = 500 * time.Millisecond, 500 * time.Millisecond
	go fix3Paste(s)
	go s.Heartbeat(c.Ping, every, within)
	time.Sleep(300 * time.Millisecond)
	agent.stop.Store(true)
	if !ended(s, every+liveness.Allowance+time.Second) {
		t.Fatal("a stream whose agent stopped reading stayed open")
	}
}

// Frames read from the agent are progress: while the agent's output flows, no
// ping goes out at all, although the agent answers none.
func TestFix3OutputFromTheAgentPutsThePingOff(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		for c.Write(r.Context(), websocket.MessageBinary, []byte("output")) == nil {
			time.Sleep(10 * time.Millisecond)
		}
	}))
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	s := fixStream(t, c)
	go func() {
		b := make([]byte, 64)
		for {
			if _, err := s.Read(b); err != nil {
				return
			}
		}
	}()
	var pings atomic.Int32
	go s.Heartbeat(func(ctx context.Context) error { pings.Add(1); return c.Ping(ctx) }, 50*time.Millisecond, 150*time.Millisecond)
	if ended(s, time.Second) {
		t.Fatal("a stream with output flowing was ended")
	}
	if n := pings.Load(); n != 0 {
		t.Fatal(n, "pings went out while output flowed")
	}
}
