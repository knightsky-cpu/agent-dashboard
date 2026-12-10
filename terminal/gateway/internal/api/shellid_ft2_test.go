package api

import (
	"context"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/shells"
)

// Pass FT2, terminal-web-5's gateway half: every shell in the list, create
// and ticket replies carries "id", on this hub and on the agents' machines.
// A ticket asked for by id refuses a shell whose id differs ("not_found"),
// and so does the socket, when the shell was replaced after the ticket.

// ft2Tmux is a stateful fake tmux that keeps each session's @lab-term-id.
type ft2Tmux struct {
	mu       sync.Mutex
	sessions map[string]string // name: id option
	sids     map[string]string // FT2b: name: tmux's own session id
	next     int
	pid      string // FT2c: the server's pid; fakePid when empty
}

func (x *ft2Tmux) run(_ context.Context, a []string, _ string) ([]byte, error) {
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.pid == "" {
		x.pid = fakePid
	}
	// FT2c's tmux: sessions are named by their own id.
	nameOf := func(sid string) string {
		for name, s := range x.sids {
			if s == sid {
				if _, ok := x.sessions[name]; ok {
					return name
				}
			}
		}
		return ""
	}
	switch a[1] {
	case "list-sessions":
		var lines []string
		for name := range x.sessions {
			lines = append(lines, strings.NewReplacer("#{session_attached}", "0", "#{session_name}", name, "#{session_id}", x.sids[name], "#{pid}", x.pid).Replace(a[3]))
		}
		sort.Strings(lines)
		return []byte(strings.Join(lines, "\n")), nil
	case "show-options":
		if name := nameOf(a[3]); name != "" && x.sessions[name] != "" {
			return []byte(x.sessions[name] + "\n"), nil
		}
	case "new-session":
		x.sessions[a[4]] = ""
		if x.sids == nil {
			x.sids = map[string]string{}
		}
		x.sids[a[4]] = "$" + strconv.Itoa(x.next)
		x.next++
		return []byte(x.sids[a[4]] + " " + x.pid + "\n"), nil
	case "kill-session":
		delete(x.sessions, nameOf(a[3]))
	case "set-option":
		name := nameOf(a[3])
		if name == "" {
			return nil, errors.New("no session")
		}
		if a[4] == "@lab-term-id" {
			x.sessions[name] = a[5]
		}
	case "display-message":
		if name := nameOf(a[4]); name != "" {
			return []byte(x.pid + " " + a[4] + " " + x.sessions[name] + "\n"), nil
		}
		return []byte(x.pid + " \n"), nil
	}
	return nil, nil
}

// ft2Setup is setup with this hub's shells on a stateful fake tmux.
func ft2Setup(t *testing.T) (*fixture, *ft2Tmux) {
	t.Helper()
	f := setup(t)
	x := &ft2Tmux{sessions: map[string]string{}}
	m, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: x.run})
	if err != nil {
		t.Fatal(err)
	}
	f.api.config.Shells = m
	f.enroll(t)
	f.step(t, 1)
	return f, x
}

func idOf(t *testing.T, reply map[string]any) string {
	t.Helper()
	id, _ := reply["id"].(string)
	if !shells.ValidID(id) {
		t.Fatal("no valid id in", reply)
	}
	return id
}

func shellIDs(t *testing.T, list map[string]any) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, s := range list["shells"].([]any) {
		m := s.(map[string]any)
		id, _ := m["id"].(string)
		if !shells.ValidID(id) {
			t.Fatal("a shell with no valid id", m)
		}
		out[m["name"].(string)] = id
	}
	return out
}

func TestFT2HubShellIDs(t *testing.T) {
	f, _ := ft2Setup(t)
	made := f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	id, _ := made["id"].(string)
	if made["name"] != "lab-term-1" || !shells.ValidID(id) {
		t.Fatal("create reply", made)
	}
	if got := shellIDs(t, f.request(t, "GET", "/api/shells", nil, 200)); got["lab-term-1"] != id {
		t.Fatal("list", got, id)
	}
	// A ticket by name or by the same id names the shell's id.
	for _, body := range []map[string]any{{"shell": "lab-term-1"}, {"shell": "lab-term-1", "id": id}} {
		out := f.request(t, "POST", "/api/ticket", body, 200)
		if out["id"] != id || out["ticket"] == nil {
			t.Fatal("ticket reply", out)
		}
	}
}

func TestFT2HubTicketRefusesAnotherID(t *testing.T) {
	f, _ := ft2Setup(t)
	old := idOf(t, f.request(t, "POST", "/api/shells", map[string]any{}, 201))
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1"}, 204)
	wantCode(t, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1", "id": old}, 404), "not_found")
	// The same name made again is another shell.
	again := f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	if again["name"] != "lab-term-1" || again["id"] == old {
		t.Fatal("remade shell", again, old)
	}
	wantCode(t, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1", "id": old}, 404), "not_found")
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1", "id": again["id"]}, 200)
	// An id that is not one is a bad request.
	wantCode(t, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1", "id": "short"}, 400), "bad_request")
}

// A ticket is for the shell it was minted for: if the shell is replaced by
// one of the same name before the socket opens, the socket refuses it.
func TestFT2HubSocketRefusesAReplacedShell(t *testing.T) {
	f, x := ft2Setup(t)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	x.mu.Lock()
	x.sessions["lab-term-1"] = strings.Repeat("n", 24) // ended and made again
	x.mu.Unlock()
	wantCode(t, f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 404), "not_found")
	// The same shell still opens (426: this test speaks no WebSocket).
	ticket = f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 426)
}

// ft2Remote brings the fake agent "beta" online with a phone signed in.
func ft2Remote(t *testing.T) (*fixture, *fakeAgent) {
	t.Helper()
	f := setup(t)
	listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	f.enroll(t)
	f.step(t, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	a := newFakeAgent(t, f.server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.conn.CloseNow() })
	return f, a
}

func TestFT2AgentShellIDs(t *testing.T) {
	f, _ := ft2Remote(t)
	made := f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	id, _ := made["id"].(string)
	if made["name"] != "lab-term-1" || !shells.ValidID(id) {
		t.Fatal("create reply", made)
	}
	if got := shellIDs(t, f.request(t, "GET", "/api/shells?machine=beta", nil, 200)); got["lab-term-1"] != id {
		t.Fatal("list", got, id)
	}
	for _, body := range []map[string]any{{"machine": "beta", "shell": "lab-term-1"}, {"machine": "beta", "shell": "lab-term-1", "id": id}} {
		if out := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", body), 200); out["id"] != id {
			t.Fatal("ticket reply", out)
		}
	}
}

func TestFT2AgentTicketRefusesAnotherID(t *testing.T) {
	f, a := ft2Remote(t)
	old := idOf(t, f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201))
	a.mu.Lock()
	a.shells[0].ID = strings.Repeat("r", 24) // ended and made again
	a.mu.Unlock()
	wantCode(t, f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1", "id": old}), 404), "not_found")
	wantCode(t, f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1", "id": "x"}), 400), "bad_request")
}

func TestFT2AgentSocketRefusesAReplacedShell(t *testing.T) {
	f, a := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	a.mu.Lock()
	a.shells[0].ID = strings.Repeat("r", 24)
	a.mu.Unlock()
	wantCode(t, f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", nil, 404), "not_found")
	if len(a.streams) != 0 {
		t.Fatal("the agent was asked to attach a replaced shell")
	}
}

// The hub never passes on an agent's shell that has no valid id, nor a new
// shell the agent made without one.
func TestFT2AgentShellsWithoutIDs(t *testing.T) {
	f, a := ft2Remote(t)
	a.mu.Lock()
	a.noIDs = true
	a.mu.Unlock()
	wantCode(t, f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 503), "unavailable")
	if list := f.request(t, "GET", "/api/shells?machine=beta", nil, 200)["shells"].([]any); len(list) != 0 {
		t.Fatal("a shell with no id was listed", list)
	}
}
