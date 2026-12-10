package audit

import (
	"bytes"
	"encoding/json"
	"testing"
)

// Pass DS1: not_saved is appended after the last reason, so every existing
// reason keeps its number and word.
func TestNotSavedReasonIsAppended(t *testing.T) {
	if NotSaved != AgentSignature+1 {
		t.Fatalf("NotSaved = %d, want %d (right after AgentSignature)", NotSaved, AgentSignature+1)
	}
	var out bytes.Buffer
	l, err := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{6}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	for reason, word := range map[Reason]string{NotSaved: "not_saved", AgentSignature: "agent_signature", NoReason: ""} {
		out.Reset()
		if err := l.Record(KillSwitch, "", "", KillRoute, reason); err != nil {
			t.Fatal(err)
		}
		var event map[string]any
		if err := json.Unmarshal(out.Bytes(), &event); err != nil {
			t.Fatal(err)
		}
		got, _ := event["reason"].(string)
		if got != word {
			t.Fatalf("reason %d logged as %q, want %q", reason, got, word)
		}
	}
	out.Reset()
	_ = l.Record(KillSwitch, "", "", KillRoute, NotSaved+1)
	var event map[string]any
	_ = json.Unmarshal(out.Bytes(), &event)
	if event["reason"] != "unknown" {
		t.Fatalf("the reason after NotSaved logged as %v", event["reason"])
	}
}
