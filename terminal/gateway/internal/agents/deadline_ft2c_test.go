package agents

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/wsterm"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F2: every write on an agent stream has a deadline,
// and one that times out ends the stream as a disconnect. The reproduction:
// a live phone, through the real bridge, pastes into a stream whose agent
// went silent (socket open, reading nothing) while its output was still
// coming. The paste fills the socket and blocks; the ack the bridge owes the
// agent waits on the paste; the bridge's output loop waits on the ack, so the
// stream's heartbeat (which pings only while the bridge reads) never pings.
// Without deadlines the stream stayed open for good.

type ft2cGate struct{}

func (ft2cGate) Allowed(string) bool { return true }

func TestFT2cPasteIntoASilentAgentEndsTheStream(t *testing.T) {
	// The agent: sends 384 KiB of output, then reads nothing, socket open.
	hold := make(chan struct{})
	agentSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
		if err != nil {
			return
		}
		defer c.CloseNow()
		out := make([]byte, 32<<10)
		for range 12 {
			if c.Write(r.Context(), websocket.MessageBinary, out) != nil {
				return
			}
		}
		select {
		case <-hold:
		case <-r.Context().Done():
		}
	}))
	l, err := (&net.ListenConfig{Control: fix3Buffers(64 << 10)}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	agentSrv.Listener.Close()
	agentSrv.Listener = l
	agentSrv.Start()
	t.Cleanup(func() { close(hold); agentSrv.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	dialer := &net.Dialer{Control: fix3Buffers(64 << 10)}
	ac, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(agentSrv.URL, "http"), &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{DialContext: dialer.DialContext}}, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		t.Fatal(err)
	}
	ac.SetReadLimit(1 << 20)
	s := fixStream(t, ac)
	const every, within, allowance, write = 200 * time.Millisecond, 200 * time.Millisecond, 800 * time.Millisecond, time.Second
	s.SetAllowance(allowance)
	s.writeTimeout = write
	go s.Heartbeat(ac.Ping, every, within)

	// The phone, through the real bridge.
	var bridge *wsterm.Bridge
	phoneSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridge.Handler("session-a", s).ServeHTTP(w, r)
	}))
	t.Cleanup(phoneSrv.Close)
	if bridge, err = wsterm.New(phoneSrv.URL, ft2cGate{}); err != nil {
		t.Fatal(err)
	}
	phone, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(phoneSrv.URL, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {phoneSrv.URL}}})
	if err != nil {
		t.Fatal(err)
	}
	defer phone.CloseNow()
	phone.SetReadLimit(1 << 20)
	var got atomic.Int64
	ack := func() error {
		return phone.Write(ctx, websocket.MessageText, []byte(`{"type":"ack","bytes":`+strconv.FormatInt(got.Load(), 10)+`}`))
	}
	read := func(n int64) {
		for got.Load() < n {
			_, b, err := phone.Read(ctx)
			if err != nil {
				return
			}
			got.Add(int64(len(b)))
		}
	}
	if err := phone.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	// The phone reads the first window but has not acked it yet when it
	// pastes; the paste blocks on the agent's full socket.
	read(256 << 10)
	go func() {
		paste := make([]byte, 32<<10)
		for range 16 {
			if phone.Write(ctx, websocket.MessageBinary, paste) != nil {
				return
			}
		}
	}()
	time.Sleep(300 * time.Millisecond)
	// Now the ack: the bridge sends on, and its next ack to the agent queues
	// behind the paste.
	if err := ack(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	closed := make(chan error, 1)
	go func() {
		read(320 << 10)
		_ = ack()
		for {
			if _, _, err := phone.Read(ctx); err != nil {
				closed <- err
				return
			}
		}
	}()
	select {
	case <-s.Done():
	case <-time.After(every + allowance + write + time.Second):
		t.Fatal("the stream of a silent agent stayed open")
	}
	t.Logf("ended %v after the ack", time.Since(start))
	// The phone's socket is not wedged: it is closed cleanly, as when an
	// agent disconnects, and the page reconnects.
	select {
	case err := <-closed:
		if code := websocket.CloseStatus(err); code != websocket.StatusNormalClosure && code != websocket.StatusGoingAway {
			t.Fatalf("the phone's socket ended with %v, want a clean close", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the phone's socket was not closed after its stream ended")
	}
}

// stuckConn takes no write: each waits for its context, as a write to an
// agent that stopped reading does once the socket is full.
type stuckConn struct{ closed chan struct{} }

func (c *stuckConn) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	<-ctx.Done()
	return 0, nil, ctx.Err()
}

func (c *stuckConn) Write(ctx context.Context, _ websocket.MessageType, _ []byte) error {
	<-ctx.Done()
	return ctx.Err()
}

func (c *stuckConn) CloseNow() error { return nil }

// Each kind of write on its own has the deadline, and its timeout ends the
// stream: the input, a resize, and the hub's ack.
func TestFT2cEveryStreamWriteHasADeadline(t *testing.T) {
	const write = 300 * time.Millisecond
	for _, tc := range []struct {
		name string
		call func(*Stream)
	}{
		{"input", func(s *Stream) { _, _ = s.Write([]byte("x")) }},
		{"resize", func(s *Stream) { _ = s.Resize(24, 80) }},
		{"ack", func(s *Stream) { s.Delivered(AckStep) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := fixStream(t, &stuckConn{})
			s.writeTimeout = write
			returned := make(chan struct{})
			go func() { tc.call(s); close(returned) }()
			select {
			case <-s.Done():
			case <-time.After(write + time.Second):
				t.Fatal("a stuck write never ended the stream")
			}
			<-returned
		})
	}
}

// Without a test override the deadline is the agent's own write timeout.
func TestFT2cTheDefaultWriteTimeout(t *testing.T) {
	if WriteTimeout != 10*time.Second {
		t.Fatalf("WriteTimeout = %v, want 10s", WriteTimeout)
	}
}

// Review 201 F6 (M11b): only a late pong is spared by output read meanwhile;
// a ping that fails any other way ends the stream even then.
func TestFT2cAFailedPingIsNotSparedByOutput(t *testing.T) {
	s := fixStream(t, &stuckConn{})
	s.reading.Store(true)
	ping := func(context.Context) error {
		s.frames.Add(1) // output read while the ping was out
		return errBrokenPing
	}
	go s.Heartbeat(ping, 50*time.Millisecond, 50*time.Millisecond)
	select {
	case <-s.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("a failed ping was taken as a late pong")
	}
}

var errBrokenPing = errors.New("the transport broke")
