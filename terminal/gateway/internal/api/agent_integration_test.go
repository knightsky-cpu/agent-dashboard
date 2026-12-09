package api

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agent"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// TestRealAgentThroughHub runs the real terminal agent (internal/agent) against
// this hub's real routes over loopback TLS: enroll with a one-time code, connect,
// list, create and end shells on the agent's machine, and type through an
// attached shell from the phone's side.
func TestRealAgentThroughHub(t *testing.T) {
	f := setup(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skip("no loopback listener:", err)
	}
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
	server.StartTLS()
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Every request for https://alpha.invalid goes to the test server; the
	// Host stays alpha.invalid, and the certificate is checked for its own name.
	base := server.Client().Transport.(*http.Transport).Clone()
	base.TLSClientConfig.ServerName = "example.com"
	base.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, listener.Addr().String())
	}
	client := &http.Client{Transport: base}

	// The agent's machine "beta": its own fake tmux.
	var mu sync.Mutex
	var names []string
	manager, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		switch a[1] {
		case "list-sessions":
			lines := make([]string, len(names))
			for i, n := range names {
				lines[i] = "0 " + ft2bSid(n) + " id-of-" + n + " " + ft2bSid(n) + " " + n // FT2b format
			}
			return []byte(strings.Join(lines, "\n")), nil
		case "new-session":
			names = append(names, a[4])
		case "kill-session":
			for i, n := range names {
				if "="+n == a[3] {
					names = append(names[:i], names[i+1:]...)
					break
				}
			}
		}
		return nil, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan []string, 4)
	a, err := agent.New(agent.Config{Hub: origin, Machine: "beta", Key: newAgentKey(t), Client: client, Shells: manager,
		Start: func(_ context.Context, argv []string, _ term.Options) (agent.Terminal, error) {
			started <- argv
			return newEcho(), nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Enroll(ctx, f.agentCode(t)); err != nil {
		t.Fatal("enroll:", err)
	}
	runCtx, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- a.Run(runCtx) }()
	defer func() {
		stop()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("agent did not stop")
		}
	}()

	// The phone signs in to the hub and waits for beta to come online.
	f.enroll(t)
	f.step(t, 1)
	for {
		m := f.request(t, "GET", "/api/machines", nil, 200)["machines"].([]any)
		if len(m) == 2 && m[1].(map[string]any)["name"] == "beta" && m[1].(map[string]any)["online"] == true {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("beta never came online", m)
		case <-time.After(20 * time.Millisecond):
		}
	}
	if got := f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)["name"]; got != "lab-term-1" {
		t.Fatal("create on beta", got)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta", "name": "lab-term-x"}, 201)
	f.request(t, "POST", "/api/shells/end", map[string]any{"machine": "beta", "name": "lab-term-x"}, 204)
	list := f.request(t, "GET", "/api/shells?machine=beta", nil, 200)
	if shells := list["shells"].([]any); len(shells) != 1 || shells[0].(map[string]any)["name"] != "lab-term-1" || len(f.names) != 0 {
		t.Fatal("beta's list", list, f.names)
	}

	// Attach from the phone: resize starts beta's PTY on tmux, bytes echo back.
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"machine": "beta", "shell": "lab-term-1"}, 200)["ticket"].(string)
	phone, _, err := websocket.Dial(ctx, "wss://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", &websocket.DialOptions{
		HTTPClient: client, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err != nil {
		t.Fatal("phone socket:", err)
	}
	defer phone.CloseNow()
	if err := phone.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":30,"cols":90}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case argv := <-started:
		// FT2b: attached by tmux's own session id.
		if len(argv) == 0 || argv[0] != "/fake/tmux" || strings.Join(argv[1:], " ") != "attach-session -t $1" {
			t.Fatal("beta started", argv)
		}
	case <-ctx.Done():
		t.Fatal("beta's PTY never started")
	}
	data := []byte("echo hi\r\xf0\x9f\x98\x80")
	if err := phone.Write(ctx, websocket.MessageBinary, data); err != nil {
		t.Fatal(err)
	}
	var got []byte
	for len(got) < len(data) {
		kind, part, err := phone.Read(ctx)
		if err != nil || kind != websocket.MessageBinary {
			t.Fatal("echo:", err)
		}
		got = append(got, part...)
	}
	if !bytes.Equal(got, data) {
		t.Fatalf("echo %q", got)
	}
	// Removing beta at the hub closes the phone's socket.
	if err := f.api.config.Agents.Remove("beta"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := phone.Read(ctx); err == nil {
		t.Fatal("phone socket still open after beta was removed")
	}
}
