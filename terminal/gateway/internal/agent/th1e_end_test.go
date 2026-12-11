package agent

import (
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// TH1-7: an end frame may carry shellId; the agent ends the shell only when
// the id matches, refuses an invalid one, and keeps the name-only end.

func TestTH1EAgentEndChecksTheShellID(t *testing.T) {
	h := startHub(t)
	runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	ask := func(f agentproto.Frame) agentproto.Frame {
		t.Helper()
		send(t, hc, f)
		got := receive(t, hc)
		if got.Type != "result" || got.ID != f.ID {
			t.Fatalf("answer to %+v: %+v", f, got)
		}
		return got
	}
	count := func(id string) int {
		return len(ask(agentproto.Frame{Type: "list", ID: id}).Shells)
	}
	made := ask(agentproto.Frame{Type: "create", ID: "c1"})
	other := strings.Repeat("o", 24)
	if got := ask(signed(t, h.origin, agentproto.Frame{Type: "end", ID: "e1", Name: made.Name, ShellID: other})); got.Error != "not_found" {
		t.Fatalf("a mismatched id: %+v", got)
	}
	if count("l1") != 1 {
		t.Fatal("a mismatched id ended the shell")
	}
	if got := ask(signed(t, h.origin, agentproto.Frame{Type: "end", ID: "e2", Name: made.Name, ShellID: "short"})); got.Error != "bad_request" {
		t.Fatalf("an invalid id: %+v", got)
	}
	if count("l2") != 1 {
		t.Fatal("an invalid id ended the shell")
	}
	if got := ask(signed(t, h.origin, agentproto.Frame{Type: "end", ID: "e3", Name: made.Name, ShellID: made.ShellID})); got.Error != "" {
		t.Fatalf("the matching id: %+v", got)
	}
	if count("l3") != 0 {
		t.Fatal("the matching id did not end the shell")
	}
}
