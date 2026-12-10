package api

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/shells"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F4: the ticket binds the tmux server's pid, the
// session id and the shell id. Just before the PTY starts (on the first
// resize, however late), all three are checked again in one query; a shell
// that is not exactly the one the ticket was for is never attached.

// ft2cOpenSocket mints a ticket for lab-term-1 and opens its socket, sending
// no resize yet.
func ft2cOpenSocket(t *testing.T, f *fixture) *websocket.Conn {
	t.Helper()
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := dialHub(ctx, f.server, "/ws?ticket="+ticket+"&shell=lab-term-1", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	return c
}

// ft2cResizeStartsNothing sends the first resize and checks that no PTY
// starts and the socket ends.
func ft2cResizeStartsNothing(t *testing.T, c *websocket.Conn, starts *ft2bStarts) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	for {
		if _, _, err := c.Read(ctx); err != nil {
			if websocket.CloseStatus(err) == -1 && ctx.Err() != nil {
				t.Fatal("the socket stayed open")
			}
			break
		}
	}
	starts.mu.Lock()
	defer starts.mu.Unlock()
	if len(starts.argv) != 0 {
		t.Fatalf("attached %q", starts.argv)
	}
}

// With the fake: the server restarted (a new pid) and gave the new shell of
// the same name the same "$0".
func TestFT2cHubDelayedResizeRefusesARestartedServer(t *testing.T) {
	f, x := ft2Setup(t)
	starts := &ft2bStarts{ch: make(chan struct{}, 4)}
	f.api.config.Start = starts.start
	listen(t, f)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	c := ft2cOpenSocket(t, f)
	x.mu.Lock()
	x.pid = "4343"
	x.sessions["lab-term-1"] = strings.Repeat("r", 24)
	x.mu.Unlock()
	ft2cResizeStartsNothing(t, c, starts)
}

// The socket itself refuses a ticket whose server is gone (404).
func TestFT2cHubSocketRefusesARestartedServer(t *testing.T) {
	f, x := ft2Setup(t)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	x.mu.Lock()
	x.pid = "4343"
	x.mu.Unlock()
	wantCode(t, f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 404), "not_found")
}

// Review 201 F4's reproduction against real tmux: the only shell is ended
// (tmux exits) and made again as "$0" under a new server, after the socket
// opened and before its first resize.
func TestFT2cHubRealTmuxRestartIsNeverAttached(t *testing.T) {
	path, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is not installed: the real-tmux tests need it")
	}
	dir, err := os.MkdirTemp(os.TempDir(), "tx")
	if err != nil {
		t.Fatal(err)
	}
	wrapper := dir + "/tmux"
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\nunset TMUX\nexec '"+path+"' -S '"+dir+"/s' \"$@\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = exec.CommandContext(ctx, wrapper, "kill-server").Run()
		_ = os.RemoveAll(dir)
	})
	f := setup(t)
	m, err := shells.New(shells.Config{Tmux: wrapper, Home: dir, LoginShell: "/bin/sh"})
	if err != nil {
		t.Fatal(err)
	}
	f.api.config.Shells = m
	starts := &ft2bStarts{ch: make(chan struct{}, 4)}
	f.api.config.Start = starts.start
	f.enroll(t)
	f.step(t, 1)
	listen(t, f)
	first := f.request(t, "POST", "/api/shells", map[string]any{}, 201)["id"]
	c := ft2cOpenSocket(t, f)
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1"}, 204)
	// FT2d: wait until tmux reports no server on the socket, so the next
	// shell is made under a new one (the race itself is covered in shells).
	// The old pid is not watched: an exited server can stay a zombie
	// (review 204 F1).
	gone := false
	for deadline := time.Now().Add(5 * time.Second); !gone && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		out, err := exec.CommandContext(ctx, wrapper, "list-sessions").CombinedOutput()
		cancel()
		var exit *exec.ExitError
		gone = errors.As(err, &exit) && exit.ExitCode() == 1 && (strings.HasPrefix(string(out), "no server running on ") || strings.HasPrefix(string(out), "error connecting to "))
	}
	if !gone {
		t.Fatal("tmux still reports a server 5 s after its last session ended")
	}
	again := f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	if again["name"] != "lab-term-1" || again["id"] == first {
		t.Fatal(again, first)
	}
	ft2cResizeStartsNothing(t, c, starts)
}

// 198 F2's reproduction, FT2c: the shell is ended and made again under the
// same name (a new session id and id) after the socket opened and before the
// first resize; nothing is attached.
func TestFT2cHubDelayedResizeRefusesAReplacedShell(t *testing.T) {
	f, x := ft2Setup(t)
	starts := &ft2bStarts{ch: make(chan struct{}, 4)}
	f.api.config.Start = starts.start
	listen(t, f)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	c := ft2cOpenSocket(t, f)
	x.mu.Lock()
	x.sessions["lab-term-1"] = strings.Repeat("n", 24)
	x.sids["lab-term-1"] = "$9"
	x.mu.Unlock()
	ft2cResizeStartsNothing(t, c, starts)
}

// The remote socket checks the whole binding against the agent's list: the
// same name, shell id and session id under a restarted tmux server (another
// pid) is refused before the agent is asked to attach.
func TestFT2cAgentSocketRefusesARestartedServer(t *testing.T) {
	f, a := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	a.mu.Lock()
	a.shells[0].Server = "4343"
	a.mu.Unlock()
	wantCode(t, f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", nil, 404), "not_found")
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.attachs) != 0 {
		t.Fatal("the agent was asked to attach")
	}
}

// The agent is asked for the ticket's whole binding, server pid included.
func TestFT2cAgentAttachCarriesTheServer(t *testing.T) {
	f, a := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	a.mu.Lock()
	bound := a.shells[0]
	a.mu.Unlock()
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", nil, 426) // this test speaks no WebSocket
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.attachs) != 1 || a.attachs[0].Server != bound.Server || bound.Server == "" || a.attachs[0].ShellID != bound.ID || a.attachs[0].Session != bound.Session {
		t.Fatalf("attach frames %+v, bound %+v", a.attachs, bound)
	}
	for len(a.streams) > 0 {
		(<-a.streams).CloseNow()
	}
}
