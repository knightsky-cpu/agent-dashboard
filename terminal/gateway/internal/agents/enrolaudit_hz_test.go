package agents

import (
	"bytes"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
)

// HZ FT-178 F7 (M24): an agent enrolment finished after its challenge expired
// is refused and audited once, as agent_enroll_refused with reason expired,
// tagged with the machine, and it stores no agent.
func TestHZExpiredAgentFinishEnrollIsAudited(t *testing.T) {
	var out bytes.Buffer
	log, _ := audit.New(&out, nil, nil)
	r, clk, _ := newRegistry(t, Config{Audit: log})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	code, _ := r.NewCode()
	ch, err := r.BeginEnroll(code, "alpha", pub)
	if err != nil {
		t.Fatal(err)
	}
	out.Reset()
	clk.add(ChallengeTTL)
	sig := signFor(t, k, agentproto.Enroll, "alpha", ch, "")
	if err := r.FinishEnroll(ch, sig); err == nil {
		t.Fatal("an expired enrolment was accepted")
	}
	if len(r.Machines()) != 0 {
		t.Fatal("an expired enrolment stored an agent")
	}
	got := fixEvents(t, &out)
	fixWant(t, got, "agent_enroll_refused//agent/enroll/expired")
	if got[0].Agent == "" || got[0].Agent == "alpha" {
		t.Fatalf("expired refusal machine tag %q: want the audit tag, never the name", got[0].Agent)
	}
}
