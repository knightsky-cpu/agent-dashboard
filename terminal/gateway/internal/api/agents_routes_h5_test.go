package api

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"

	"github.com/coder/websocket"
)

// Pass H5t: the hardening follow-ups for the hub's agent routes.

const h5tStreamID = "c3RyZWFtLWlkLTAwMDAwMQ"

// h5tWriteText writes one masked text frame (all-zero mask) on a raw socket.
func h5tWriteText(t *testing.T, conn net.Conn, payload []byte) {
	t.Helper()
	frame := []byte{0x81}
	switch n := len(payload); {
	case n < 126:
		frame = append(frame, 0x80|byte(n))
	case n < 1<<16:
		frame = append(frame, 0x80|126, byte(n>>8), byte(n))
	default:
		t.Fatal("frame too long for the test")
	}
	frame = append(frame, 0, 0, 0, 0)
	if _, err := conn.Write(append(frame, payload...)); err != nil {
		t.Fatal(err)
	}
}

// h5tRawChallenge reads the hub's challenge frame on a raw agent socket.
func h5tRawChallenge(t *testing.T, br *bufio.Reader) []byte {
	t.Helper()
	op, payload, err := readRawFrame(br)
	if err != nil || op != 1 {
		t.Fatal("no challenge", op, err)
	}
	f, err := agentproto.Decode(payload)
	if err != nil || f.Type != "challenge" {
		t.Fatal("bad challenge frame", string(payload))
	}
	ch, err := bin(f.Challenge)
	if err != nil {
		t.Fatal(err)
	}
	return ch
}

// h5tRefusedPromptly reads to the end of a raw agent socket: the hub must send
// a 1008 close frame and drop the connection within a second, although the
// agent never answers the close.
func h5tRefusedPromptly(t *testing.T, br *bufio.Reader, what string) {
	t.Helper()
	start := time.Now()
	code := -1
	for {
		op, payload, err := readRawFrame(br)
		if err != nil {
			break
		}
		if op == 8 && len(payload) >= 2 {
			code = int(binary.BigEndian.Uint16(payload))
		}
	}
	if code != int(websocket.StatusPolicyViolation) {
		t.Fatal(what, ": close code", code, "want 1008")
	}
	if d := time.Since(start); d > time.Second {
		t.Fatal(what, ": connection held for", d)
	}
}

// Review 148 M1: after Close the enrollment routes answer 503, whatever the body.
func TestH5EnrollRoutesUnavailableAfterClose(t *testing.T) {
	f := setup(t)
	k := newAgentKey(t)
	pub := encode(agentproto.MarshalPublic(&k.PublicKey))
	code := f.agentCode(t)
	ch := decode(t, f.request(t, "POST", "/agent/enroll", map[string]any{"code": code, "machine": "beta", "publicKey": pub}, 200)["challenge"])
	code = f.agentCode(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := f.api.Close(ctx); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		path string
		body map[string]any
	}{
		{"/agent/enroll", map[string]any{"code": code, "machine": "gamma", "publicKey": encode(agentproto.MarshalPublic(&newAgentKey(t).PublicKey))}},
		{"/agent/enroll", map[string]any{"code": code, "machine": "gamma", "publicKey": "AA"}},
		{"/agent/enroll/finish", map[string]any{"challenge": encode(ch), "signature": encode(agentSign(t, k, agentproto.Enroll, "beta", ch, ""))}},
		{"/agent/enroll/finish", map[string]any{"challenge": "A+", "signature": "AA"}},
	} {
		if got := f.request(t, "POST", c.path, c.body, 503)["error"]; got != "unavailable" {
			t.Fatal(c.path, got)
		}
	}
	if len(f.api.config.Agents.Machines()) != 0 {
		t.Fatal("enrolled after Close")
	}
}

// Review 148 M2: an upgrade that fails gives its handshake place back.
func TestH5FailedUpgradesFreeHandshakePlaces(t *testing.T) {
	f := setup(t)
	for i := 0; i < 2*maxAgentHandshakes; i++ {
		f.request(t, "GET", "/agent/connect", nil, 426)
		f.request(t, "GET", "/agent/stream", nil, 426)
	}
	if n := f.api.placesHeld(); n != 0 {
		t.Fatal("failed upgrades hold", n, "handshake places")
	}
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, status := dialStatus(ctx, server, "/agent/connect")
	if status != 101 {
		t.Fatal("an agent was refused after failed upgrades", status)
	}
	c.CloseNow()
}

// Review 148 M3: a hello whose signature Connect refuses, and a stream answer
// whose id ClaimStream refuses, both get a 1008 close and are dropped within
// killPoll, although the agent never answers the close.
func TestH5ConnectAndClaimRefusalsDropPromptly(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)

	conn, br := rawAgent(t, server, "/agent/connect")
	ch := h5tRawChallenge(t, br)
	hello, _ := json.Marshal(agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, newAgentKey(t), agentproto.Connect, "beta", ch, ""))})
	h5tWriteText(t, conn, hello)
	h5tRefusedPromptly(t, br, "connect refused")
	if f.api.config.Agents.Machines()[0].Online {
		t.Fatal("refused agent online")
	}

	conn, br = rawAgent(t, server, "/agent/stream")
	ch = h5tRawChallenge(t, br)
	answer, _ := json.Marshal(agentproto.Frame{Type: "stream", Machine: "beta", Stream: h5tStreamID, Signature: encode(agentSign(t, k, agentproto.Stream, "beta", ch, h5tStreamID))})
	h5tWriteText(t, conn, answer)
	h5tRefusedPromptly(t, br, "claim refused")
}

// Review 148 M4 and review 150 M3: a handshake in progress runs under the
// registry's context, so CloseAll (the kill switch) ends it at once, before
// the agent has answered.
func TestH5CloseAllEndsHandshakesInProgress(t *testing.T) {
	for _, path := range []string{"/agent/connect", "/agent/stream"} {
		t.Run(strings.TrimPrefix(path, "/agent/"), func(t *testing.T) {
			f := setup(t)
			server := listen(t, f)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			c, status := dialStatus(ctx, server, path)
			if status != 101 {
				t.Fatal(status)
			}
			defer c.CloseNow()
			readChallenge(t, ctx, c)
			f.api.config.Agents.CloseAll()
			start := time.Now()
			rctx, rcancel := context.WithTimeout(ctx, 3*time.Second)
			defer rcancel()
			if _, data, err := c.Read(rctx); err == nil {
				t.Fatal("the hub sent", string(data))
			}
			if d := time.Since(start); d > time.Second {
				t.Fatal("a handshake in progress outlived CloseAll by", d)
			}
		})
	}
}

// Review 150 M2: a registry that is stopped (its handshake context already
// cancelled) refuses the upgrade with 503, even when the hub's own kill
// check let the request through.
func TestH5StoppedRegistryRefusesUpgrade(t *testing.T) {
	f := setup(t)
	reg, err := agents.New(agents.Config{Origin: origin, Hub: "alpha", Killed: func() bool { return true }})
	if err != nil {
		t.Fatal(err)
	}
	config := f.api.config
	config.Agents = reg
	a, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	f.api = a
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, path := range []string{"/agent/connect", "/agent/stream"} {
		if c, status := dialStatus(ctx, server, path); status != 503 {
			if c != nil {
				c.CloseNow()
			}
			t.Fatal(path, "upgraded while the registry is stopped:", status)
		}
	}
}

// Review 148 M5 and review 150 M4: a request for a newly registered link waits
// for "ready": the agent's first frame after its hello is always "ready".
func TestH5RequestsWaitForReady(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	listed := make(chan error, 1)
	hook := func() {
		go func() { _, err := f.api.config.Agents.List(ctx, "beta"); listed <- err }()
		time.Sleep(100 * time.Millisecond) // time enough for an unguarded request to go out
	}
	agentReadyHook.Store(&hook)
	t.Cleanup(func() { agentReadyHook.Store(nil) })
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal("the agent's first frame after its hello was not ready:", err)
	}
	if err := <-listed; err != nil {
		t.Fatal("the waiting request failed", err)
	}
}

// h5tDialStatus dials a browser socket and returns the refusal's status, or 101.
func h5tDialStatus(ctx context.Context, server *httptest.Server, path string, header http.Header) (*websocket.Conn, int) {
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return http.DefaultTransport.RoundTrip(r)
	})
	c, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+path, &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: header})
	if err != nil {
		if resp == nil {
			return nil, 0
		}
		return nil, resp.StatusCode
	}
	return c, 101
}

func h5tNoAttach(t *testing.T, a *fakeAgent, what string) {
	t.Helper()
	select {
	case <-a.streams:
		t.Fatal("the agent attached for", what)
	case <-time.After(100 * time.Millisecond):
	}
}

// Review 145 F7: /ws for an agent's shell keeps every check of the hub's own:
// a stale step-up and a reused ticket are refused before the agent is asked
// to attach, and an idle-expired session ends the open socket and its stream.
func TestH5AgentSocketRechecks(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	f.enroll(t)
	f.step(t, 1)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	header := func() http.Header {
		return http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}
	}
	path := func(ticket string) string { return "/ws?ticket=" + ticket + "&shell=lab-term-1&machine=beta" }
	ticket := func() string {
		return f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	}

	// A stale step-up, with the ticket itself still fresh (tickets last 30 s).
	f.advance(StepWindow - 10*time.Second)
	stale := ticket()
	f.advance(11 * time.Second)
	if _, status := h5tDialStatus(ctx, server, path(stale), header()); status != 403 {
		t.Fatal("stale step-up", status)
	}
	h5tNoAttach(t, a, "a stale step-up")
	f.step(t, 2)

	// A ticket is used once.
	once := ticket()
	c, status := h5tDialStatus(ctx, server, path(once), header())
	if status != 101 {
		t.Fatal("first use", status)
	}
	stream := <-a.streams
	c.Close(websocket.StatusNormalClosure, "")
	waitClosed(t, ctx, stream, "agent stream after the browser left")
	if _, status := h5tDialStatus(ctx, server, path(once), header()); status != 403 {
		t.Fatal("reused ticket", status)
	}
	h5tNoAttach(t, a, "a reused ticket")

	// An idle-expired session ends the open socket; its input never reaches the agent.
	c, status = h5tDialStatus(ctx, server, path(ticket()), header())
	if status != 101 {
		t.Fatal(status)
	}
	defer c.CloseNow()
	stream = <-a.streams
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	<-a.resizes
	f.advance(time.Hour + time.Second)
	if err := c.Write(ctx, websocket.MessageBinary, []byte("late")); err != nil {
		t.Fatal(err)
	}
	if _, data, err := c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatal("idle-expired socket", string(data), err)
	}
	waitClosed(t, ctx, stream, "agent stream of an idle-expired session")
	for {
		select {
		case in := <-a.inputs:
			if strings.Contains(string(in), "late") {
				t.Fatal("input after the session expired reached the agent")
			}
			continue
		default:
		}
		break
	}
}

// Review 145 F7: a removed agent cannot connect again with its old key.
func TestH5RemovedAgentCannotReconnect(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.api.config.Agents.Remove("beta"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-a.closed:
	case <-ctx.Done():
		t.Fatal("the removed agent's connection was kept")
	}
	again := newFakeAgent(t, server, "beta", k)
	if err := again.connect(ctx, nil); err == nil {
		t.Fatal("a removed agent connected again")
	}
	if len(f.api.config.Agents.Machines()) != 0 {
		t.Fatal("the removed agent is listed")
	}
}

// Review 145 F7: /agent/stream refusals over a real WebSocket, each with an
// exact 1008 close; only the offered machine's own signed answer claims it.
func TestH5AgentStreamRefusals(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	kb, kg := newAgentKey(t), newAgentKey(t)
	f.enrollAgent(t, "beta", kb)
	f.enrollAgent(t, "gamma", kg)
	reg := f.api.config.Agents
	sent := make(chan agentproto.Frame, 4)
	ch, _ := agents.Challenge()
	link, err := reg.Connect("beta", ch, agentSign(t, kb, agentproto.Connect, "beta", ch, ""), func(_ context.Context, b []byte) error {
		fr, _ := agentproto.Decode(b)
		sent <- fr
		return nil
	}, func() {})
	if err != nil {
		t.Fatal(err)
	}
	opened := make(chan error, 1)
	go func() {
		s, err := reg.OpenStream(ctx, "beta", ft2cShell("lab-term-1", "$1"))
		if err == nil {
			s.Close()
		}
		opened <- err
	}()
	attach := <-sent
	id := attach.Stream
	link.Deliver(agentproto.Frame{Type: "result", ID: attach.ID})
	a := newFakeAgent(t, server, "beta", kb)
	for name, reply := range map[string]func(ch []byte) agentproto.Frame{
		"another machine": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "stream", Machine: "gamma", Stream: id, Signature: encode(agentSign(t, kg, agentproto.Stream, "gamma", ch, id))}
		},
		"another key": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "stream", Machine: "beta", Stream: id, Signature: encode(agentSign(t, kg, agentproto.Stream, "beta", ch, id))}
		},
		"connect purpose": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "stream", Machine: "beta", Stream: id, Signature: encode(agentSign(t, kb, agentproto.Connect, "beta", ch, ""))}
		},
		"another stream id": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "stream", Machine: "beta", Stream: h5tStreamID, Signature: encode(agentSign(t, kb, agentproto.Stream, "beta", ch, h5tStreamID))}
		},
		"a hello": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "beta", Stream: id, Signature: encode(agentSign(t, kb, agentproto.Stream, "beta", ch, id))}
		},
	} {
		c, err := a.handshake(ctx, "/agent/stream", reply)
		if err != nil {
			t.Fatal(name, err)
		}
		if err := waitClosed(t, ctx, c, name); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatal(name, "closed with", err)
		}
	}
	c, err := a.handshake(ctx, "/agent/stream", func(ch []byte) agentproto.Frame {
		return agentproto.Frame{Type: "stream", Machine: "beta", Stream: id, Signature: encode(agentSign(t, kb, agentproto.Stream, "beta", ch, id))}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := <-opened; err != nil {
		t.Fatal("the offered machine's own answer did not claim its stream", err)
	}
}

// Review 145 F7: over HTTP, an agent code allows five failed attempts, lasts
// ten minutes and enrolls once.
func TestH5AgentEnrollCodeRules(t *testing.T) {
	f := setup(t)
	body := func(code string) map[string]any {
		return map[string]any{"code": code, "machine": "beta", "publicKey": encode(agentproto.MarshalPublic(&newAgentKey(t).PublicKey))}
	}
	wrong := func(code string) string {
		if code == "00000000" {
			return "00000001"
		}
		return "00000000"
	}
	// Four failures leave the code usable; the fifth ends it.
	code := f.agentCode(t)
	for range 4 {
		f.request(t, "POST", "/agent/enroll", body(wrong(code)), 403)
	}
	f.request(t, "POST", "/agent/enroll", body(code), 200)
	code = f.agentCode(t)
	for range 5 {
		f.request(t, "POST", "/agent/enroll", body(wrong(code)), 403)
	}
	f.request(t, "POST", "/agent/enroll", body(code), 403)
	// Ten minutes: just inside works, exactly at the end does not.
	code = f.agentCode(t)
	f.advance(10*time.Minute - time.Millisecond)
	f.request(t, "POST", "/agent/enroll", body(code), 200)
	code = f.agentCode(t)
	f.advance(10 * time.Minute)
	f.request(t, "POST", "/agent/enroll", body(code), 403)
	// Single use.
	code = f.agentCode(t)
	f.request(t, "POST", "/agent/enroll", body(code), 200)
	f.request(t, "POST", "/agent/enroll", body(code), 403)
}

// Review 133 R133-1, the agent path: when the bridge's own check has passed
// but the session ended before the write (here the bridge's gate always
// passes), the stream's Touch refuses: no input or resize reaches the agent,
// and the agent's stream ends.
func TestH5AgentStreamRefusesInputAfterSessionEnds(t *testing.T) {
	f := setupCustom(t, nil, nil, openGate{})
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	f.enroll(t)
	f.step(t, 1)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	c, status := h5tDialStatus(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if status != 101 {
		t.Fatal(status)
	}
	defer c.CloseNow()
	stream := <-a.streams
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	<-a.resizes
	if err := c.Write(ctx, websocket.MessageBinary, []byte("live")); err != nil {
		t.Fatal(err)
	}
	if in := <-a.inputs; string(in) != "live" {
		t.Fatal("input while live", string(in))
	}
	f.advance(2 * time.Hour) // past the idle limit: the table ends the session on its next look
	_ = c.Write(ctx, websocket.MessageBinary, []byte("late"))
	_ = c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":30,"cols":90}`))
	// The echo of "live" may still be on its way: read it off, then the
	// socket must end without ever answering "late".
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			if ctx.Err() != nil {
				t.Fatal("the socket stayed open after the session ended")
			}
			break
		}
		if string(data) != "live" {
			t.Fatalf("the agent answered input sent after the session ended: %q", data)
		}
	}
	waitClosed(t, ctx, stream, "agent stream after the session ended")
	select {
	case in := <-a.inputs:
		t.Fatalf("input after the session ended reached the agent: %q", in)
	case got := <-a.resizes:
		t.Fatal("a resize after the session ended reached the agent", got)
	default:
	}
}

// Review 165 F4: the handshake runs under the context taken before the
// upgrade. A CloseAll that lands between the upgrade and the handshake (when
// the registry renews its context) still ends it at once: the socket closes
// without waiting for the agent's answer. (The library may still send the
// challenge: a write whose lock is free does not look at its context.)
func TestH5CloseAllAfterUpgradeEndsHandshake(t *testing.T) {
	for _, path := range []string{"/agent/connect", "/agent/stream"} {
		t.Run(strings.TrimPrefix(path, "/agent/"), func(t *testing.T) {
			f := setup(t)
			server := listen(t, f)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			hook := func() { f.api.config.Agents.CloseAll() }
			agentAcceptedHook.Store(&hook)
			t.Cleanup(func() { agentAcceptedHook.Store(nil) })
			c, status := dialStatus(ctx, server, path)
			if status != 101 {
				t.Fatal(status)
			}
			defer c.CloseNow()
			rctx, rcancel := context.WithTimeout(ctx, 3*time.Second)
			defer rcancel()
			start := time.Now()
			for {
				if _, _, err := c.Read(rctx); err != nil {
					break
				}
			}
			if d := time.Since(start); d > time.Second {
				t.Fatal("the handshake outlived CloseAll by", d)
			}
		})
	}
}
