package audit

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// Audit fix gateway-4: the agent events have fixed names, the machine name is
// an HMAC tag in its own domain, and no other identifier is written.
func TestFixAgentVocabularyAndPrivacy(t *testing.T) {
	kinds := map[Kind]string{AgentEnrolled: "agent_enrolled", AgentEnrollRefused: "agent_enroll_refused", AgentRemoved: "agent_removed", AgentConnected: "agent_connected", AgentReplaced: "agent_replaced", AgentDisconnected: "agent_disconnected", AgentRefused: "agent_refused"}
	routes := map[Route]string{AgentEnrollRoute: "/agent/enroll", AgentConnectRoute: "/agent/connect"}
	reasons := map[Reason]string{AgentCode: "agent_code", AgentTaken: "agent_taken", AgentSignature: "agent_signature"}
	var out bytes.Buffer
	l, err := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	decode := func() map[string]any {
		t.Helper()
		var event map[string]any
		if err := json.Unmarshal(out.Bytes(), &event); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.String(), "secret") {
			t.Fatal("raw machine name leaked", out.String())
		}
		out.Reset()
		return event
	}
	for kind, name := range kinds {
		if err := l.RecordAgent(kind, "secret-machine", RootRoute, NoReason); err != nil {
			t.Fatal(err)
		}
		event := decode()
		if event["kind"] != name || len(event["agent"].(string)) != 24 || event["session"] != nil || event["device"] != nil {
			t.Fatal(name, event)
		}
	}
	for route, name := range routes {
		_ = l.RecordAgent(AgentConnected, "secret-machine", route, NoReason)
		if event := decode(); event["route"] != name {
			t.Fatal(name, event)
		}
	}
	for reason, name := range reasons {
		_ = l.RecordAgent(AgentEnrollRefused, "secret-machine", AgentEnrollRoute, reason)
		if event := decode(); event["reason"] != name {
			t.Fatal(name, event)
		}
	}
	// The agent tag is not the device tag of the same string.
	_ = l.RecordAgent(AgentConnected, "secret-machine", RootRoute, NoReason)
	agent := decode()["agent"]
	_ = l.Record(DevicePaired, "", "secret-machine", RootRoute, NoReason)
	if device := decode()["device"]; device == agent {
		t.Fatal("agent and device tags share a domain")
	}
	// Existing lines keep their shape: no agent field.
	_ = l.Record(GateRejected, "", "", RootRoute, BadHost)
	if _, ok := decode()["agent"]; ok {
		t.Fatal("agent field on a non-agent event")
	}
}
