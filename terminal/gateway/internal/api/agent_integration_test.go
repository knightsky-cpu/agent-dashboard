package api

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
		out, now := namesTmux(a, names) // FT2c's tmux (fake_ft2c_test.go)
		names = now
		return out, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan []string, 4)
	// PB: the agent's state folder, where it pins the owner's keys.
	state := filepath.Join(t.TempDir(), "state")
	if err := agent.PrepareStateDir(state); err != nil {
		t.Fatal(err)
	}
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

	// The phone signs in to the hub and waits for beta to come online, and
	// (PB) to pin the phone's passkey: the hub sends it no owners frame
	// until a device exists, then the one with this device's key.
	f.enroll(t)
	f.step(t, 1)
	for {
		m := f.request(t, "GET", "/api/machines", nil, 200)["machines"].([]any)
		_, pinned := os.Stat(filepath.Join(state, "owner.json"))
		if len(m) == 2 && m[1].(map[string]any)["name"] == "beta" && m[1].(map[string]any)["online"] == true && pinned == nil {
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
	f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-x"}), 204)
	list := f.request(t, "GET", "/api/shells?machine=beta", nil, 200)
	if shells := list["shells"].([]any); len(shells) != 1 || shells[0].(map[string]any)["name"] != "lab-term-1" || len(f.names) != 0 {
		t.Fatal("beta's list", list, f.names)
	}

	// Attach from the phone: resize starts beta's PTY on tmux, bytes echo back.
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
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
	// PB: the real agent checks the tab. One signed for another shell gets
	// a ticket (the hub does not read tabs), but the attach is refused and
	// (PBb F1) the upgraded socket is closed with 4403 owner_unverified.
	wrong := map[string]any{"machine": "beta", "shell": "lab-term-1", "tab": f.tab(t, "attach", "beta", "lab-term-9")}
	ticket = f.request(t, "POST", "/api/ticket", wrong, 200)["ticket"].(string)
	refused, _, err := websocket.Dial(ctx, "wss://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", &websocket.DialOptions{
		HTTPClient: client, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err != nil {
		t.Fatal("the refused attach's upgrade:", err)
	}
	if _, _, err := refused.Read(ctx); websocket.CloseStatus(err) != CloseOwnerUnverified {
		t.Fatal("an attach with another shell's tab was not refused", err)
	}
	refused.CloseNow()
	// Ending with a tab for another shell is refused the same way.
	wrong = map[string]any{"machine": "beta", "name": "lab-term-1", "tab": f.tab(t, "end", "beta", "lab-term-9")}
	wantCode(t, f.request(t, "POST", "/api/shells/end", wrong, 403), "owner_unverified")
	// Removing beta at the hub closes the phone's socket.
	if err := f.api.config.Agents.Remove("beta"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := phone.Read(ctx); err == nil {
		t.Fatal("phone socket still open after beta was removed")
	}
}
