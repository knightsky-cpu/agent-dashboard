package api

import (
	"context"
	"net/http"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Audit fix gateway-2: refusals that need no session write at most a small
// budget of audit lines per source and minute, so one tailnet peer cannot
// fill the hub's disk; other peers' refusals and every authenticated action
// are still written.

func TestFixUnauthenticatedAuditLinesAreLimitedPerSource(t *testing.T) {
	out := &lockedLog{}
	f := setupLogged(t, out)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	f.cookie = nil
	refusals := func() int {
		return out.count("gate_rejected") + out.count("step_up_refused") + out.count("pairing_redemption_failed")
	}
	before, okBefore := refusals(), out.count("step_up_ok")
	for i := 0; i < 100; i++ {
		f.fromPeer(t, "203.0.113.9", "GET", "/nope", nil)
		f.fromPeer(t, "203.0.113.9", "POST", "/api/signin/key", map[string]any{"challenge": "AA", "publicKey": "AA", "signature": "AA"})
		f.fromPeer(t, "203.0.113.9", "POST", "/api/pair/redeem", map[string]any{"code": "000000"})
	}
	flood := refusals() - before
	if flood == 0 || flood > 20 {
		t.Fatal("one peer wrote", flood, "refusal lines")
	}
	if n := out.count("audit_suppressed"); n != 1 {
		t.Fatal("suppression marked", n, "times")
	}
	// Another peer's refusal is still written.
	f.fromPeer(t, "203.0.113.2", "GET", "/nope", nil)
	if refusals()-before != flood+1 {
		t.Fatal("another peer's refusal was dropped")
	}
	// The flooding peer's own sign-in is authenticated: always written.
	ch := decode(t, f.jsonOf(t, f.fromPeer(t, "203.0.113.9", "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}))["challenge"])
	if w := f.fromPeer(t, "203.0.113.9", "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}); w.Code != 200 {
		t.Fatal("sign-in", w.Code, w.Body.String())
	}
	if out.count("step_up_ok") != okBefore+1 {
		t.Fatal("an authenticated sign-in was not written")
	}
}

func TestFixRefusedAgentLinesAreLimitedPerSource(t *testing.T) {
	out := &lockedLog{}
	f := setupLogged(t, out)
	server := listen(t, f)
	f.enrollAgent(t, "beta", newAgentKey(t))
	stranger := newAgentKey(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	hostile := http.Header{"X-Forwarded-For": {"203.0.113.9"}}
	for i := 0; i < 30; i++ {
		c, status := h5tDialStatus(ctx, server, "/agent/connect", hostile)
		if status != 101 {
			t.Fatal(i, status)
		}
		ch := readChallenge(t, ctx, c)
		hello := agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, stranger, agentproto.Connect, "beta", ch, ""))}
		if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(hello)); err != nil {
			t.Fatal(err)
		}
		_, _, err := c.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatal("not refused", err)
		}
		c.CloseNow()
	}
	waitFor(t, "the refusals were not written", func() bool { return out.count("audit_suppressed") == 1 })
	if n := out.count("agent_refused"); n != 20 {
		t.Fatal("one peer wrote", n, "refused-agent lines")
	}
}
