package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// auditEvents reads the audit lines written so far.
func auditEvents(t *testing.T, out *lockedLog) []map[string]any {
	t.Helper()
	var events []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if line == "" {
			continue
		}
		var e map[string]any
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatal(err, line)
		}
		events = append(events, e)
	}
	return events
}

func hzCount(events []map[string]any, kind string) int {
	n := 0
	for _, e := range events {
		if e["kind"] == kind {
			n++
		}
	}
	return n
}

// HZ FT-181 F5 and F6 (M18, M19): a refused agent signature on /agent/connect
// and on /agent/stream is audited with the machine's tag, the same tag its
// enrolment carries, and within the budget of the request's own source: one
// peer's flood never uses up another peer's lines.
func TestHZRefusedAgentLinesCarryTheMachineAndTheRealSource(t *testing.T) {
	for _, path := range []string{"/agent/connect", "/agent/stream"} {
		t.Run(path, func(t *testing.T) {
			out := &lockedLog{}
			f := setupLogged(t, out)
			server := listen(t, f)
			f.enrollAgent(t, "beta", newAgentKey(t))
			stranger := newAgentKey(t)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			refuse := func(peer string) {
				c, status := h5tDialStatus(ctx, server, path, http.Header{"X-Forwarded-For": {peer}})
				if status != 101 {
					t.Fatal(peer, status)
				}
				defer c.CloseNow()
				ch := readChallenge(t, ctx, c)
				frame := agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, stranger, agentproto.Connect, "beta", ch, ""))}
				if path == "/agent/stream" {
					frame = agentproto.Frame{Type: "stream", Machine: "beta", Stream: "stream-aaaaaaaaaaaa", Signature: encode(agentSign(t, stranger, agentproto.Stream, "beta", ch, "stream-aaaaaaaaaaaa"))}
				}
				if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(frame)); err != nil {
					t.Fatal(err)
				}
				if _, _, err := c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
					t.Fatal("not refused", err)
				}
			}
			for i := 0; i < 22; i++ {
				refuse("203.0.113.9")
			}
			waitFor(t, "the flood was not limited", func() bool { return out.count("audit_suppressed") == 1 })
			if n := out.count("agent_refused"); n != 20 {
				t.Fatal("one peer wrote", n, "refused-agent lines")
			}
			refuse("203.0.113.10")
			waitFor(t, "another peer's refusal was dropped", func() bool { return out.count("agent_refused") == 21 })
			events := auditEvents(t, out)
			var enrolled string
			for _, e := range events {
				if e["kind"] == "agent_enrolled" {
					enrolled, _ = e["agent"].(string)
				}
			}
			if len(enrolled) != 24 {
				t.Fatalf("enrolment carries no machine tag: %q", enrolled)
			}
			for _, e := range events {
				switch e["kind"] {
				case "agent_refused":
					if e["agent"] != enrolled || e["route"] != path {
						t.Fatalf("refused line %v: want machine tag %q and route %q", e, enrolled, path)
					}
				case "audit_suppressed":
					if _, ok := e["agent"]; ok {
						t.Fatalf("the suppression mark names a machine: %v", e)
					}
				}
			}
		})
	}
}

// HZ FT-178 F5 (M25): /api/signin/passkey writes its refusals within the
// source's budget as /api/signin/key does: a flood from one peer is cut to the
// budget and marked once, and another peer's refusal is still written.
func TestHZPasskeySignInRefusalsAreLimitedPerSource(t *testing.T) {
	out := &lockedLog{}
	f := setupLogged(t, out)
	refuse := func(peer string) *httptest.ResponseRecorder {
		return f.fromPeer(t, peer, "POST", "/api/signin/passkey", map[string]any{"challenge": "AA", "credentialId": "AA", "clientDataJSON": "AA", "authenticatorData": "AA", "signature": "AA"})
	}
	for i := 0; i < 100; i++ {
		if w := refuse("203.0.113.9"); w.Code == 200 {
			t.Fatal("a bogus passkey sign-in succeeded")
		}
	}
	if n := out.count("step_up_refused"); n != 20 {
		t.Fatal("one peer wrote", n, "refusal lines")
	}
	if n := out.count("audit_suppressed"); n != 1 {
		t.Fatal("suppression marked", n, "times")
	}
	refuse("203.0.113.2")
	if n := out.count("step_up_refused"); n != 21 {
		t.Fatal("another peer's refusal was dropped", n)
	}
}
