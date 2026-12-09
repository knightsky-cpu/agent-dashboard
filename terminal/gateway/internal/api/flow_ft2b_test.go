package api

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agent"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// Pass FT2b, review 198 F1, end to end: a real agent floods a shell's
// output through the hub to a phone that acks as the page does. Output flows
// on (the hub acks the agent as it writes on to the phone), and what the
// agent's PTY has produced beyond what the phone received stays within the
// two windows (agent to hub, hub to phone) plus what each side holds.

type ft2bFlood struct {
	read   atomic.Int64
	closed chan struct{}
	once   sync.Once
}

func (f *ft2bFlood) Read(b []byte) (int, error) {
	select {
	case <-f.closed:
		return 0, io.EOF
	default:
	}
	clear(b)
	f.read.Add(int64(len(b)))
	return len(b), nil
}
func (f *ft2bFlood) Write(b []byte) (int, error) { return len(b), nil }
func (f *ft2bFlood) Resize(uint16, uint16) error { return nil }
func (f *ft2bFlood) Close() error                { f.once.Do(func() { close(f.closed) }); return nil }

func TestFT2bFloodThroughAnAgentFlowsAndStaysBounded(t *testing.T) {
	f := setup(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skip("no loopback listener:", err)
	}
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
	server.StartTLS()
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	base := server.Client().Transport.(*http.Transport).Clone()
	base.TLSClientConfig.ServerName = "example.com"
	base.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, listener.Addr().String())
	}
	client := &http.Client{Transport: base}
	var mu sync.Mutex
	names := []string{"lab-term-1"}
	manager, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		if a[1] == "list-sessions" {
			lines := make([]string, len(names))
			for i, n := range names {
				lines[i] = "0 " + ft2bSid(n) + " id-of-" + n + " " + ft2bSid(n) + " " + n
			}
			return []byte(strings.Join(lines, "\n")), nil
		}
		return nil, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	pty := &ft2bFlood{closed: make(chan struct{})}
	a, err := agent.New(agent.Config{Hub: origin, Machine: "beta", Key: newAgentKey(t), Client: client, Shells: manager,
		Start: func(context.Context, []string, term.Options) (agent.Terminal, error) { return pty, nil }})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Enroll(ctx, f.agentCode(t)); err != nil {
		t.Fatal("enroll:", err)
	}
	runCtx, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- a.Run(runCtx) }()
	defer func() { stop(); <-done }()
	f.enroll(t)
	f.step(t, 1)
	for {
		m := f.request(t, "GET", "/api/machines", nil, 200)["machines"].([]any)
		if len(m) == 2 && m[1].(map[string]any)["online"] == true {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("beta never came online")
		case <-time.After(20 * time.Millisecond):
		}
	}
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"machine": "beta", "shell": "lab-term-1"}, 200)["ticket"].(string)
	phone, _, err := websocket.Dial(ctx, "wss://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", &websocket.DialOptions{
		HTTPClient: client, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err != nil {
		t.Fatal("phone socket:", err)
	}
	defer phone.CloseNow()
	phone.SetReadLimit(1 << 20)
	if err := phone.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	var got, acked int64
	for got < 16<<20 {
		_, b, err := phone.Read(ctx)
		if err != nil {
			t.Fatalf("after %d bytes: %v", got, err)
		}
		got += int64(len(b))
		if got-acked >= 64<<10 {
			acked = got
			if err := phone.Write(ctx, websocket.MessageText, []byte(`{"type":"ack","bytes":`+strconv.FormatInt(got, 10)+`}`)); err != nil {
				t.Fatal(err)
			}
		}
	}
	// The phone stops reading and acking: the PTY is soon read no further.
	time.Sleep(500 * time.Millisecond)
	ahead := pty.read.Load() - got
	// Two windows, plus the agent's read (32 KiB), the hub's buffers (one
	// frame and one 64 KiB message) and the frames in flight.
	if ahead > 2*256<<10+256<<10 {
		t.Fatalf("the PTY was read %d bytes ahead of the phone", ahead)
	}
	time.Sleep(500 * time.Millisecond)
	if again := pty.read.Load() - got; again != ahead {
		t.Fatalf("the PTY was still read: %d then %d bytes ahead", ahead, again)
	}
}
