package agent

import (
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F4, on the agent: an attach names the whole binding
// (tmux's server pid, the session id and the shell id). The agent attaches
// only if all three match now, and checks them again just before the PTY
// starts, however late the first resize comes.

func ft2cAttach(id, session, server string) agentproto.Frame {
	return agentproto.Frame{Type: "attach", ID: id, Name: "lab-term-1", Session: session, ShellID: "id-of-lab-term-1", Server: server, Stream: streamID}
}

func TestFT2cAttachChecksTheWholeBinding(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	noID := ft2cAttach("r2", "$1", "4242")
	noID.ShellID = ""
	otherID := ft2cAttach("r4", "$1", "4242")
	otherID.ShellID = "id-of-another-shell"
	for _, c := range []struct {
		f    agentproto.Frame
		want string
	}{
		{ft2cAttach("r1", "$1", "4343"), "not_found"}, // another tmux server
		{noID, "bad_request"},
		{ft2cAttach("r3", "$1", ""), "bad_request"},
		{otherID, "not_found"},
		{ft2cAttach("r5", "$1", "0"), "bad_request"},
	} {
		send(t, hc, signed(t, h.origin, c.f))
		if got := receive(t, hc); got.ID != c.f.ID || got.Error != c.want {
			t.Fatalf("%+v: %+v", c.f, got)
		}
	}
	select {
	case <-h.streams:
		t.Fatal("a refused attach dialled a stream")
	case <-time.After(100 * time.Millisecond):
	}
}

// 201 F4's reproduction: the server restarts (a new pid) and gives the new
// shell the same "$1" and name before the first resize. Nothing is attached
// and the stream ends.
func TestFT2cDelayedResizeRefusesARestartedServer(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, signed(t, h.origin, ft2cAttach("s1", "$1", "4242")))
	hs := waitFor(t, h.streams, "verified stream")
	if res := receive(t, hc); res.Error != "" {
		t.Fatalf("attach %+v", res)
	}
	r.tmux.mu.Lock()
	r.tmux.pid = "4343"
	r.tmux.mu.Unlock()
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	streamClosed(t, hs)
	r.starts.mu.Lock()
	defer r.starts.mu.Unlock()
	if len(r.starts.argv) != 0 {
		t.Fatalf("attached %q", r.starts.argv)
	}
}

func TestFT2cListCarriesTheServer(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-3"] = true
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, agentproto.Frame{Type: "list", ID: "l1"})
	if got := receive(t, hc); len(got.Shells) != 1 || got.Shells[0].Server != "4242" || got.Shells[0].Session != "$3" {
		t.Fatalf("list %+v", got)
	}
}
