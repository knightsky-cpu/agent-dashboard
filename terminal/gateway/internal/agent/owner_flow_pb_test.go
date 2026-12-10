package agent

import (
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// PB through the fake hub: the owners frame after ready pins the test owner,
// and every attach and end must carry that owner's pass and a tab.

func TestPBAttachAndEndNeedTheOwner(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.sessions["lab-term-2"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	attach := agentproto.Frame{Type: "attach", ID: "u1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}
	send(t, hc, attach)
	if got := receive(t, hc); got.ID != "u1" || got.Error != "unauthorized" {
		t.Fatalf("unsigned attach: %+v", got)
	}
	// Another owner's pass is refused too.
	send(t, hc, grant{origin: h.origin, owner: newKey(t)}.apply(t, agentproto.Frame{Type: "end", ID: "u2", Name: "lab-term-2"}))
	if got := receive(t, hc); got.ID != "u2" || got.Error != "unauthorized" {
		t.Fatalf("stranger's end: %+v", got)
	}
	send(t, hc, agentproto.Frame{Type: "end", ID: "u3", Name: "lab-term-2"})
	if got := receive(t, hc); got.ID != "u3" || got.Error != "unauthorized" {
		t.Fatalf("unsigned end: %+v", got)
	}
	r.tmux.mu.Lock()
	ended := r.tmux.sessions["lab-term-2"]
	_, still := r.tmux.sessions["lab-term-2"]
	r.tmux.mu.Unlock()
	if !still || ended {
		t.Fatal("a refused end touched the shell")
	}
	// An extra field beside the signed parts is still a bad request.
	bad := signed(t, h.origin, attach)
	bad.Rows = 3
	send(t, hc, bad)
	if got := receive(t, hc); got.Error != "bad_request" {
		t.Fatalf("extra field: %+v", got)
	}
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "end", ID: "s2", Name: "lab-term-2"}))
	if got := receive(t, hc); got.ID != "s2" || got.Error != "" {
		t.Fatalf("signed end: %+v", got)
	}
	send(t, hc, signed(t, h.origin, attach))
	waitFor(t, h.streams, "verified stream")
	if got := receive(t, hc); got.ID != "u1" || got.Error != "" {
		t.Fatalf("signed attach: %+v", got)
	}
}

func TestPBHelloReportsThePin(t *testing.T) {
	h := startHub(t)
	runAgent(t, h, nil)
	if hello := waitFor(t, h.hellos, "first hello"); hello.Owner != "" {
		t.Fatalf("unpinned hello carries %q", hello.Owner)
	}
	hc := waitFor(t, h.controls, "control connection")
	// A list answered after the owners frame proves it was taken.
	send(t, hc, agentproto.Frame{Type: "list", ID: "1"})
	receive(t, hc)
	hc.c.Close(websocket.StatusGoingAway, "")
	hello := waitFor(t, h.hellos, "second hello")
	if want := agentproto.Fingerprint([]agentproto.OwnerKey{ownerOf(testOwner())}); hello.Owner != want {
		t.Fatalf("pinned hello %q, want %q", hello.Owner, want)
	}
}

// With no owners frame, nothing is pinned and nothing is attached.
func TestPBUnpinnedRefusesAttach(t *testing.T) {
	h := startHub(t)
	h.noOwners.Store(true)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
	if got := receive(t, hc); got.Error != "unauthorized" {
		t.Fatalf("unpinned attach: %+v", got)
	}
	// An owners frame with a stray field is ignored: still unpinned.
	sendRaw(t, hc, websocket.MessageText, []byte(`{"type":"owners","id":"x","owners":{"keys":[],"endorsements":[]}}`))
	send(t, hc, agentproto.Frame{Type: "list", ID: "2"})
	if got := receive(t, hc); got.ID != "2" {
		t.Fatalf("after a stray owners frame: %+v", got)
	}
	if _, ok, _ := loadOwners(r.agent.config.StateDir); ok {
		t.Fatal("an owners frame with a stray field was pinned")
	}
}
