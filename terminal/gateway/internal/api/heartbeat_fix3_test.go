package api

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"

	"github.com/coder/websocket"
)

// Review 181 F2, the control link: a link that delivered data since the
// heartbeat last looked (a frame read from the agent, or a request written to
// it that completed) is alive and is not pinged. Only a link with no progress
// for a whole interval is pinged, and a failed ping still drops it. These run
// on real loopback connections. Each agent here never answers a ping, so only
// its progress can keep it online.

// TestFix3SendingAgentStaysOnline: frames read from the agent are progress.
func TestFix3SendingAgentStaysOnline(t *testing.T) {
	f := setup(t)
	f.api.setHeartbeat(fixPingEvery, fixPongWithin)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c := fixQuietLink(t, ctx, newFakeAgent(t, server, "beta", k))
	// A result no request waits for: the hub reads it and moves on.
	result := agentproto.Encode(agentproto.Frame{Type: "result", ID: "unasked"})
	for end := time.Now().Add(20 * fixPingEvery); time.Now().Before(end); time.Sleep(fixPingEvery / 5) {
		if err := c.Write(ctx, websocket.MessageText, result); err != nil {
			t.Fatal("the link was dropped:", err)
		}
		if !fixOnline(f, "beta") {
			t.Fatal("an agent that sends frames went offline")
		}
	}
}

// fix3DrainingLink completes /agent/connect, then drains the socket below the
// library: requests are taken off the wire, but no ping is ever answered.
func fix3DrainingLink(t *testing.T, ctx context.Context, a *fakeAgent) {
	t.Helper()
	var mu sync.Mutex
	var raw net.Conn
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
		mu.Lock()
		raw = c
		mu.Unlock()
		return c, err
	}
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return transport.RoundTrip(r)
	})}
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(a.server.URL, "http")+"/agent/connect", &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	_, data, err := c.Read(ctx)
	ch, cerr := []byte(nil), error(nil)
	if err == nil {
		var frame agentproto.Frame
		if frame, err = agentproto.Decode(data); err == nil {
			ch, cerr = bin(frame.Challenge)
		}
	}
	if err != nil || cerr != nil {
		t.Fatal("no challenge", err, cerr)
	}
	if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(a.hello(ch))); err != nil {
		t.Fatal(err)
	}
	if _, data, err := c.Read(ctx); err != nil || !strings.Contains(string(data), "ready") {
		t.Fatal("not ready", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if raw == nil {
		t.Fatal("no connection")
	}
	go func() { _, _ = io.Copy(io.Discard, raw) }()
}

// TestFix3AgentTakingRequestsStaysOnline: requests written to the agent are
// progress. FT2 (review 184 F1) changes why this holds: a completed write is
// no longer progress, but while requests flow the ping may wait up to
// liveness.Allowance, longer than this test runs (heartbeat_ft2_test.go
// shows the agent dropped once the allowance runs out).
func TestFix3AgentTakingRequestsStaysOnline(t *testing.T) {
	f := setup(t)
	f.api.setHeartbeat(fixPingEvery, fixPongWithin)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	fix3DrainingLink(t, ctx, newFakeAgent(t, server, "beta", k))
	if !fixOnline(f, "beta") {
		t.Fatal("the agent never came online")
	}
	for end := time.Now().Add(20 * fixPingEvery); time.Now().Before(end); {
		// Each request is written, then given up: nothing answers it.
		rctx, rcancel := context.WithTimeout(ctx, fixPingEvery/5)
		start := time.Now()
		_, err := f.api.config.Agents.List(rctx, "beta")
		rcancel()
		if !errors.Is(err, agents.ErrOffline) || time.Since(start) < fixPingEvery/10 {
			t.Fatal("the request was not written and waited on:", err, time.Since(start))
		}
		if !fixOnline(f, "beta") {
			t.Fatal("an agent taking requests went offline")
		}
	}
}
