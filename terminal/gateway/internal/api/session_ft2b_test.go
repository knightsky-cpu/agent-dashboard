package api

import (
	"context"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/wsterm"

	"github.com/coder/websocket"
)

// Pass FT2b, review 198 F2: a ticket is bound to tmux's own session id
// ("$N"), captured when it is minted, and the socket attaches by that id
// (hub and agent), so a later shell of the same name is never attached, even
// when the first resize comes late.

// ft2bSid is the fixtures' tmux session id for a name: "$N" for lab-term-N.
func ft2bSid(name string) string {
	if n, ok := strings.CutPrefix(name, "lab-term-"); ok {
		if _, err := strconv.Atoi(n); err == nil {
			return "$" + n
		}
	}
	return "$" + strconv.Itoa(100+len(name))
}

type ft2bStarts struct {
	mu   sync.Mutex
	argv [][]string
	ch   chan struct{}
}

func (s *ft2bStarts) start(_ context.Context, argv []string, _ term.Options) (wsterm.Terminal, error) {
	s.mu.Lock()
	s.argv = append(s.argv, append([]string(nil), argv...))
	s.mu.Unlock()
	s.ch <- struct{}{}
	return newEcho(), nil
}

// 198 F2 on the hub: the PTY attaches the ticket's session by tmux's own id.
// FT2c changes this test: it no longer replaces the shell before the first
// resize, because a replaced shell is now never attached at all (the check
// before the PTY starts refuses it: TestFT2cHubDelayedResizeRefusesAReplacedShell
// and the restart tests in restart_ft2c_test.go).
func TestFT2bHubAttachesTheTicketsSession(t *testing.T) {
	f, x := ft2Setup(t)
	starts := &ft2bStarts{ch: make(chan struct{}, 4)}
	f.api.config.Start = starts.start
	server := listen(t, f)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	x.mu.Lock()
	first := x.sids["lab-term-1"]
	x.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-starts.ch:
	case <-ctx.Done():
		t.Fatal("no PTY started")
	}
	starts.mu.Lock()
	defer starts.mu.Unlock()
	if want := []string{"/fake/tmux", "attach-session", "-t", first}; first == "" || !reflect.DeepEqual(starts.argv[0], want) {
		t.Fatalf("attached %q, want %q", starts.argv[0], want)
	}
}

// The socket refuses a ticket whose session is gone, even when a session of
// the same name holds the same id (a tmux server restart with the option
// restored by hand).
func TestFT2bHubSocketRefusesAnotherSession(t *testing.T) {
	f, x := ft2Setup(t)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	x.mu.Lock()
	x.sids["lab-term-1"] = "$9"
	x.mu.Unlock()
	wantCode(t, f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 404), "not_found")
}

// On an agent: the attach names the session the ticket was bound to.
func TestFT2bAgentAttachNamesTheTicketsSession(t *testing.T) {
	f, a := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	a.mu.Lock()
	session := a.shells[0].Session
	a.mu.Unlock()
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", nil, 426) // this test speaks no WebSocket
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.attachs) != 1 || a.attachs[0].Session != session || session == "" || a.attachs[0].Name != "lab-term-1" {
		t.Fatalf("attach frames %+v, session %q", a.attachs, session)
	}
	for len(a.streams) > 0 {
		(<-a.streams).CloseNow()
	}
}

func TestFT2bAgentSocketRefusesAnotherSession(t *testing.T) {
	f, a := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	a.mu.Lock()
	a.shells[0].Session = "$77"
	a.mu.Unlock()
	wantCode(t, f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", nil, 404), "not_found")
	if len(a.attachs) != 0 {
		t.Fatal("the agent was asked to attach")
	}
}

// tmux's session ids stay on the gateway: the page never sees them.
func TestFT2bListsDoNotShowSessionIDs(t *testing.T) {
	f, _ := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	for _, path := range []string{"/api/shells?machine=beta", "/api/shells"} {
		for _, s := range f.request(t, "GET", path, nil, 200)["shells"].([]any) {
			if _, ok := s.(map[string]any)["session"]; ok {
				t.Fatal(path, "shows a session id", s)
			}
		}
	}
}
