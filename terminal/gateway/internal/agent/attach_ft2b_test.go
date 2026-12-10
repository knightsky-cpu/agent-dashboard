package agent

import (
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Pass FT2b, review 198 F2 on the agent: the hub's attach names tmux's own
// session id, captured when the ticket was minted. The agent attaches that
// session only, by its id, so a shell of the same name made later is never
// attached, however late the first resize comes.

func TestFT2bAttachBySessionID(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "s1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
	hs := waitFor(t, h.streams, "verified stream")
	if res := receive(t, hc); res.Type != "result" || res.ID != "s1" || res.Error != "" {
		t.Fatalf("attach result %+v", res)
	}
	// The shell is ended and made again under the same name before the
	// first resize.
	r.tmux.mu.Lock()
	if r.tmux.sids == nil {
		r.tmux.sids = map[string]string{}
	}
	r.tmux.sids["lab-term-1"] = "$7"
	r.tmux.mu.Unlock()
	streamWrite(t, hs, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "resize", Rows: 24, Cols: 80}))
	// FT2c changes the outcome: the PTY no longer attaches the old "$1" (which
	// tmux may have given to another session); the check before it starts
	// refuses, and the stream ends. Attaching by "$1" when nothing changed is
	// checked by TestAttachStream.
	streamClosed(t, hs)
	r.starts.mu.Lock()
	defer r.starts.mu.Unlock()
	if len(r.starts.argv) != 0 {
		t.Fatalf("attached %q", r.starts.argv)
	}
}

func TestFT2bAttachRefusals(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	for _, c := range []struct {
		f    agentproto.Frame
		want string
	}{
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "r1", Name: "lab-term-1", Session: "$2", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}), "not_found"}, // another session holds the name now
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "r2", Name: "lab-term-1", Stream: streamID}), "bad_request"},
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "r3", Name: "lab-term-1", Session: "=lab-term-1", Stream: streamID}), "bad_request"},
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "r4", Name: "lab-term-1", Session: "$1;x", Stream: streamID}), "bad_request"},
	} {
		send(t, hc, c.f)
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

// List results carry each shell's session id for the hub to bind tickets to.
func TestFT2bListCarriesSessionIDs(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-3"] = true
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, agentproto.Frame{Type: "list", ID: "l1"})
	got := receive(t, hc)
	if len(got.Shells) != 1 || got.Shells[0].Session != "$3" {
		t.Fatalf("list %+v", got)
	}
}
