package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Audit fix gateway-3: limits that anyone on the tailnet can fill without a
// session are kept per source, so one peer cannot lock the owner out. Behind
// `tailscale serve`, the source is the peer address in X-Forwarded-For.

// fromPeer sends one request as if `tailscale serve` relayed it from peer.
func (f *fixture) fromPeer(t *testing.T, peer, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	data, _ := json.Marshal(body)
	r := httptest.NewRequest(method, origin+path, bytes.NewReader(data))
	r.Header.Set("Origin", origin)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Forwarded-For", peer)
	r.RemoteAddr = "127.0.0.1:5000" // tailscale serve connects from loopback (review 178 F9)
	w := httptest.NewRecorder()
	f.api.ServeHTTP(w, r)
	return w
}

func TestFixOnePeerCannotFillSignIn(t *testing.T) {
	f := setup(t)
	held := 0
	for i := 0; i < 32; i++ {
		if f.fromPeer(t, "203.0.113.9", "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}).Code == 200 {
			held++
		}
	}
	if held == 0 || held >= 16 {
		t.Fatal("one peer holds", held, "sign-in challenges")
	}
	for _, peer := range []string{"203.0.113.2", "203.0.113.3"} {
		if w := f.fromPeer(t, peer, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}); w.Code != 200 {
			t.Fatal("another peer's sign-in was refused", peer, w.Code, w.Body.String())
		}
	}
}

func TestFixOnePeerCannotFillAgentHandshakes(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	hostile := http.Header{"X-Forwarded-For": {"203.0.113.9"}}
	var stalled []*websocket.Conn
	defer func() {
		for _, c := range stalled {
			c.CloseNow()
		}
	}()
	for i := 0; i < maxAgentHandshakes; i++ {
		c, status := h5tDialStatus(ctx, server, "/agent/connect", hostile)
		if status != 101 {
			t.Fatal("handshake", i, "refused", status)
		}
		readChallenge(t, ctx, c)
		stalled = append(stalled, c)
	}
	if _, status := h5tDialStatus(ctx, server, "/agent/connect", hostile); status != 503 {
		t.Fatal("one peer went over its places", status)
	}
	// The enrolled agent, from its own machine, still reconnects at once.
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal("the agent was blocked by another peer's sockets:", err)
	}
	defer a.conn.CloseNow()
	if !fixOnline(f, "beta") {
		t.Fatal("not online")
	}
	// Places are given back, and a source holding none leaves the table.
	for _, c := range stalled {
		c.CloseNow()
	}
	waitFor(t, "places kept after the sockets closed", func() bool {
		f.api.mu.Lock()
		defer f.api.mu.Unlock()
		return len(f.api.handshakes) == 0
	})
}

func TestFixStrayEnrollFinishKeepsPendingEnrollment(t *testing.T) {
	f := setup(t)
	k := newAgentKey(t)
	out := f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": "beta", "publicKey": encode(agentproto.MarshalPublic(&k.PublicKey))}, 200)
	ch := decode(t, out["challenge"])
	// Anyone with the hub's Origin posts a well-formed finish in between.
	if w := f.fromPeer(t, "203.0.113.9", "POST", "/agent/enroll/finish", map[string]any{"challenge": "AA", "signature": "AA"}); w.Code != 403 {
		t.Fatal("stray finish", w.Code)
	}
	f.request(t, "POST", "/agent/enroll/finish", map[string]any{"challenge": encode(ch), "signature": encode(agentSign(t, k, agentproto.Enroll, "beta", ch, ""))}, 204)
	if m := f.api.config.Agents.Machines(); len(m) != 1 || m[0].Name != "beta" {
		t.Fatal("the real enrollment was lost", m)
	}
}
