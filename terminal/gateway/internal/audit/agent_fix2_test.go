package audit

import (
	"bytes"
	"encoding/json"
	"testing"
)

// Review 178 F3: a refused /agent/stream signature names its own route.
func TestFix2AgentStreamRouteWord(t *testing.T) {
	var out bytes.Buffer
	l, err := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	if err := l.RecordAgentFrom("203.0.113.9", AgentRefused, "beta", AgentStreamRoute, NoReason); err != nil {
		t.Fatal(err)
	}
	var event map[string]any
	if err := json.Unmarshal(out.Bytes(), &event); err != nil {
		t.Fatal(err)
	}
	if event["route"] != "/agent/stream" || event["kind"] != "agent_refused" {
		t.Fatal(event)
	}
	// The next value past the vocabulary is still unknown.
	out.Reset()
	_ = l.RecordAgent(AgentRefused, "beta", AgentStreamRoute+1, NoReason)
	if err := json.Unmarshal(out.Bytes(), &event); err != nil || event["route"] != "unknown" {
		t.Fatal(event, err)
	}
}
