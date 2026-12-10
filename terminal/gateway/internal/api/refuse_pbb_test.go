package api

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agent"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// PBb item 1 (review 231 F1): a browser cannot read the status of a refused
// WebSocket upgrade, so an agent's "unauthorized" reaches the page as a
// close code. The hub completes the upgrade with the bridge's own checks,
// then closes with 4403 "owner_unverified"; nothing else is sent.
func TestPBbAgentRefusalClosesWith4403(t *testing.T) {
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
	base := server.Client().Transport.(*http.Transport).Clone()
	base.TLSClientConfig.ServerName = "example.com"
	base.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, listener.Addr().String())
	}
	client := &http.Client{Transport: base}

	// The real agent on "beta", with its own fake tmux.
	var mu sync.Mutex
	var names []string
	manager, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		out, now := namesTmux(a, names)
		names = now
		return out, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan []string, 4)
	state := pbStateDir(t)
	a, err := agent.New(agent.Config{Hub: origin, Machine: "beta", Key: newAgentKey(t), Client: client, Shells: manager, StateDir: state, Now: f.clock,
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

	// The browser enrolls and unlocks; beta pins its passkey and only that.
	f.enroll(t)
	f.step(t, 1)
	for {
		m := f.request(t, "GET", "/api/machines", nil, 200)["machines"].([]any)
		if len(m) == 2 && m[1].(map[string]any)["online"] == true && pbPinned(state) {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("beta never came online and pinned", m)
		case <-time.After(20 * time.Millisecond):
		}
	}
	pinned, err := os.ReadFile(filepath.Join(state, "owner.json"))
	if err != nil {
		t.Fatal(err)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta", "name": "lab-term-1"}, 201)

	// The phone pairs and unlocks with a pass: paired, but not endorsed, so
	// beta never pins its key.
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
	f.cookie = nil
	phoneKey := newAppKey(t)
	f.pairApp(t, phoneKey, code)
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	pass, c := f.passFor(t, ch, f.clock().Add(time.Hour))
	f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(phoneKey.public()), "signature": encode(phoneKey.sign(t, "assert", origin, c)), "pass": pass}, 200)

	// The ticket is minted (the hub holds a pass and a tab); the attach is the agent's to refuse.
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	header := http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}
	phone, resp, err := websocket.Dial(ctx, "wss://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", &websocket.DialOptions{HTTPClient: client, HTTPHeader: header})
	if err != nil {
		t.Fatal("the upgrade was refused:", err, resp)
	}
	defer phone.CloseNow()
	// The very first thing the phone reads is the close: nothing else is sent.
	kind, data, err := phone.Read(ctx)
	var closed websocket.CloseError
	if !errors.As(err, &closed) || closed.Code != 4403 || closed.Reason != "owner_unverified" {
		t.Fatalf("read %v %q, err %v; want close 4403 owner_unverified", kind, data, err)
	}
	// Nothing reached a PTY on beta, and its pin is unchanged.
	select {
	case argv := <-started:
		t.Fatal("beta started a PTY", argv)
	case <-time.After(100 * time.Millisecond):
	}
	if now, _ := os.ReadFile(filepath.Join(state, "owner.json")); string(now) != string(pinned) {
		t.Fatal("beta's pin changed")
	}

	// The refusal keeps the bridge's checks: another origin is still an HTTP 403.
	ticket = f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	_, resp, err = websocket.Dial(ctx, "wss://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", &websocket.DialOptions{HTTPClient: client,
		HTTPHeader: http.Header{"Origin": {"https://evil.invalid"}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err == nil || resp == nil || resp.StatusCode != 403 {
		t.Fatal("another origin was upgraded", err)
	}
	// Other /ws errors keep their HTTP status: a shell beta does not have is 404.
	ticket = f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	// Ending is unchanged: still an HTTP 403 owner_unverified.
	wantCode(t, f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-1"}), 403), "owner_unverified")
	mu.Lock()
	names = nil
	mu.Unlock()
	_, resp, err = websocket.Dial(ctx, "wss://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", &websocket.DialOptions{HTTPClient: client, HTTPHeader: header})
	if err == nil || resp == nil || resp.StatusCode != 404 {
		t.Fatal("a missing shell was not an HTTP 404", err)
	}
}

// Only the agent's "unauthorized" becomes a close: every other refusal of an
// attach keeps the HTTP status it has today.
func TestPBbOnlyUnauthorizedIsAClose(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	f.enroll(t)
	f.step(t, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta", "name": "lab-term-1"}, 201)
	for refusal, want := range map[string]int{"unauthorized": 101, "not_found": 404, "limit": 409, "bad_request": 400, "other": 503} {
		a.mu.Lock()
		a.refuse = refusal
		a.mu.Unlock()
		ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
		c, status := h5tDialStatus(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
		if status != want {
			t.Fatalf("%s: status %d, want %d", refusal, status, want)
		}
		if c != nil {
			if _, _, err := c.Read(ctx); websocket.CloseStatus(err) != 4403 {
				t.Fatalf("%s: %v", refusal, err)
			}
			c.CloseNow()
		}
	}
}
