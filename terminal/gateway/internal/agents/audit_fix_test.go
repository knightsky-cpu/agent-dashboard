package agents

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
)

// Audit fix gateway-4: agent enrollment, removal, connection and disconnection
// are written to the audit log, with the machine name tagged and no secret.

type fixEvent struct {
	Kind, Agent, Route, Reason, Session, Device string
}

func fixEvents(t *testing.T, out *bytes.Buffer) []fixEvent {
	t.Helper()
	var events []fixEvent
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if line == "" {
			continue
		}
		var e fixEvent
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatal(line, err)
		}
		events = append(events, e)
	}
	out.Reset()
	return events
}

func fixWant(t *testing.T, got []fixEvent, want ...string) {
	t.Helper()
	var kinds []string
	for _, e := range got {
		kinds = append(kinds, e.Kind+"/"+e.Route+"/"+e.Reason)
	}
	if strings.Join(kinds, " ") != strings.Join(want, " ") {
		t.Fatalf("events %v; want %v", kinds, want)
	}
}

func TestFixAgentLifecycleIsAudited(t *testing.T) {
	var out bytes.Buffer
	log, err := audit.New(&out, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	r, _, _ := newRegistry(t, Config{Audit: log})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)

	code, _ := r.NewCode()
	ch, err := r.BeginEnroll(code, "beta", pub)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, "beta", ch, "")); err != nil {
		t.Fatal(err)
	}
	enrolled := fixEvents(t, &out)
	fixWant(t, enrolled, "agent_enrolled//agent/enroll/")
	tag := enrolled[0].Agent
	if len(tag) != 24 {
		t.Fatal("machine not tagged", enrolled)
	}

	first, err := connectAs(t, r, "beta", k, newFakeLink())
	if err != nil {
		t.Fatal(err)
	}
	second, err := connectAs(t, r, "beta", k, newFakeLink())
	if err != nil {
		t.Fatal(err)
	}
	first.Close() // already replaced: the machine stays online
	fixWant(t, fixEvents(t, &out), "agent_connected//agent/connect/", "agent_replaced//agent/connect/")
	second.Close()
	fixWant(t, fixEvents(t, &out), "agent_disconnected//agent/connect/")

	if _, err := connectAs(t, r, "beta", k, newFakeLink()); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := r.Remove("beta"); err != nil {
		t.Fatal(err)
	}
	removed := fixEvents(t, &out)
	fixWant(t, removed, "agent_removed///")
	if removed[0].Agent != tag {
		t.Fatal("the same machine got another tag")
	}

	// Refusals: a wrong code, a name already taken, a bad signature.
	enroll(t, r, "gamma", newKey(t))
	out.Reset()
	code, _ = r.NewCode()
	if _, err := r.BeginEnroll("00000000", "delta", pub); err == nil {
		t.Fatal("wrong code accepted")
	}
	if _, err := r.BeginEnroll(code, "gamma", pub); err == nil {
		t.Fatal("taken name accepted")
	}
	code, _ = r.NewCode()
	ch, _ = r.BeginEnroll(code, "delta", pub)
	if err := r.FinishEnroll(ch, []byte("junk")); err == nil {
		t.Fatal("bad signature accepted")
	}
	fixWant(t, fixEvents(t, &out), "agent_enroll_refused//agent/enroll/agent_code", "agent_enroll_refused//agent/enroll/agent_taken", "agent_enroll_refused//agent/enroll/agent_signature")

	// Noise from anyone, with no code or enrollment behind it, writes nothing.
	if _, err := r.BeginEnroll("12345678", "delta", pub); err == nil {
		t.Fatal("enrolled with no code")
	}
	if err := r.FinishEnroll(ch, []byte("junk")); err == nil {
		t.Fatal("finished with nothing pending")
	}
	if out.Len() != 0 {
		t.Fatal("unbacked attempts were audited", out.String())
	}
}

func TestFixAgentAuditCarriesNoSecret(t *testing.T) {
	var out bytes.Buffer
	log, _ := audit.New(&out, nil, nil)
	r, _, _ := newRegistry(t, Config{Audit: log})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	code, _ := r.NewCode()
	ch, _ := r.BeginEnroll(code, "secret-machine", pub)
	sig := signFor(t, k, agentproto.Enroll, "secret-machine", ch, "")
	if err := r.FinishEnroll(ch, sig); err != nil {
		t.Fatal(err)
	}
	l, err := connectAs(t, r, "secret-machine", k, newFakeLink())
	if err != nil {
		t.Fatal(err)
	}
	l.Close()
	_ = r.Remove("secret-machine")
	text := out.String()
	if strings.Count(text, "\n") != 4 {
		t.Fatal("expected four events", text)
	}
	for _, secret := range []string{"secret", code, base64.RawURLEncoding.EncodeToString(pub), base64.RawURLEncoding.EncodeToString(ch), base64.RawURLEncoding.EncodeToString(sig), base64.StdEncoding.EncodeToString(pub)} {
		if strings.Contains(text, secret) {
			t.Fatal("audit leaked", secret)
		}
	}
}
