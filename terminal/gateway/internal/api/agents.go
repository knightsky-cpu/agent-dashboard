package api

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/gate"
	"agentdashboard/terminal/gateway/internal/liveness"
	"agentdashboard/terminal/gateway/internal/shells"

	"github.com/coder/websocket"
)

// The terminal agents' routes (docs/briefs/t4-agents.md, Lane HB). /agent/*
// carry no session: enrollment is authorized by the one-time code and the
// agent's signature, connections and streams by the signature alone. The gate's
// Host check (and, for the enrollment POSTs, its Origin check) still applies.

const (
	agentHandshake = 10 * time.Second
	killPoll       = 250 * time.Millisecond
	// maxAgentHandshakes caps the agent sockets still unauthenticated (from
	// the upgrade until the hub's ready, or the refusal's close) that one
	// source holds; more from it are refused with 503 before the upgrade.
	// There is no shared cap, so no peer's unauthenticated sockets can block
	// another machine's agent from reconnecting (gateway-3).
	maxAgentHandshakes = 16
	// PingInterval and PingTimeout pace the hub's own heartbeat on agent
	// sockets, as the agent paces its own (gateway-1).
	PingInterval = 15 * time.Second
	PingTimeout  = 10 * time.Second
	// CloseOwnerUnverified closes a /ws whose attach the agent refused
	// (PBb F1); the page reads it as owner_unverified.
	CloseOwnerUnverified websocket.StatusCode = 4403
)

// heartbeat is the hub's ping pace for a new agent socket.
func (a *API) heartbeat() (time.Duration, time.Duration) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.pingEvery, a.pongWithin
}

func (a *API) allowance() time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.pongAllowance
}

// agentReadyHook, a test seam, runs after an agent's link is registered and
// before its "ready" is written.
var agentReadyHook atomic.Pointer[func()]

// agentAcceptedHook, a test seam, runs after an agent socket's upgrade and
// before its handshake.
var agentAcceptedHook atomic.Pointer[func()]

func agentError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, agents.ErrBadRequest):
		refuse(w, 400, "bad_request")
	case errors.Is(err, agents.ErrForbidden):
		refuse(w, 403, "forbidden")
	case errors.Is(err, agents.ErrNotFound):
		refuse(w, 404, "not_found")
	case errors.Is(err, agents.ErrLimit):
		refuse(w, 409, "limit")
	case errors.Is(err, agents.ErrUnauthorized):
		// PB item 6: the agent did not verify the owner.
		refuse(w, 403, "owner_unverified")
	default:
		refuse(w, 503, "unavailable")
	}
}

// machineOf reads the optional machine of a shell route: the query for GET,
// the body for POST. "" means this hub (omitted, empty or the hub's own name).
func (a *API) machineOf(r *http.Request, p payload) (string, bool) {
	name := p.Machine
	if r.Method == "GET" {
		q, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil || len(q["machine"]) > 1 {
			return "", false
		}
		name = q.Get("machine")
	}
	return a.normalMachine(name)
}

func (a *API) normalMachine(name string) (string, bool) {
	if name == "" || name == a.config.Machine {
		return "", true
	}
	if !agentproto.ValidMachine(name) {
		return "", false
	}
	return name, true
}

func (a *API) machines(w http.ResponseWriter) {
	list := []any{map[string]any{"name": a.config.Machine, "online": true, "local": true}}
	for _, m := range a.config.Agents.Machines() {
		list = append(list, map[string]any{"name": m.Name, "online": m.Online, "local": false})
	}
	reply(w, 200, map[string]any{"machines": list})
}

// agentShellRoute forwards the shell routes for another machine to its agent.
func (a *API) agentShellRoute(w http.ResponseWriter, r *http.Request, p payload, sessionID, machine string) {
	switch r.URL.Path {
	case "/api/shells":
		if r.Method == "GET" {
			list, err := a.config.Agents.List(r.Context(), machine)
			if err != nil {
				agentError(w, err)
				return
			}
			// The page gets name, id and attached; tmux's session ids stay here.
			out := make([]shells.Shell, 0, len(list))
			for _, s := range list {
				out = append(out, shells.Shell{Name: s.Name, ID: s.ID, Attached: s.Attached})
			}
			reply(w, 200, map[string]any{"machine": machine, "max": shells.Max, "shells": out})
			return
		}
		s, err := a.config.Agents.CreateShell(r.Context(), machine, p.Name)
		if err != nil {
			agentError(w, err)
			return
		}
		reply(w, 201, map[string]any{"name": s.Name, "id": s.ID})
	case "/api/shells/end":
		// TH1-7: a malformed id is refused before the owner check, as on the ticket route.
		if p.ID != "" && !shells.ValidID(p.ID) {
			refuse(w, 400, "bad_request")
			return
		}
		owner, ok := a.ownerAuth(w, sessionID, p.Tab)
		if !ok {
			return
		}
		if err := a.config.Agents.EndAs(r.Context(), machine, p.Name, p.ID, owner); err != nil {
			agentError(w, err)
			return
		}
		reply(w, 204, nil)
	case "/api/ticket":
		if !shells.Valid(p.Shell) || p.ID != "" && !shells.ValidID(p.ID) {
			refuse(w, 400, "bad_request")
			return
		}
		owner, ok := a.ownerAuth(w, sessionID, p.Tab)
		if !ok {
			return
		}
		s, ok, err := a.config.Agents.Lookup(r.Context(), machine, p.Shell)
		if err != nil {
			agentError(w, err)
			return
		}
		if !ok || p.ID != "" && s.ID != p.ID {
			refuse(w, 404, "not_found")
			return
		}
		a.mintTicket(w, sessionID, machine, s.Name, s.ID, s.Session, s.Server, owner)
	}
}

// After Close the enrollment routes answer 503 before looking at the body
// (review 148 M1).
func (a *API) agentEnroll(w http.ResponseWriter, p payload) {
	if a.config.Agents.Closed() {
		refuse(w, 503, "unavailable")
		return
	}
	pub, err := bin(p.PublicKey)
	if err != nil {
		refuse(w, 400, "bad_request")
		return
	}
	ch, err := a.config.Agents.BeginEnroll(p.Code, p.Machine, pub)
	if err != nil {
		agentError(w, err)
		return
	}
	reply(w, 200, map[string]any{"challenge": encode(ch)})
}

func (a *API) agentEnrollFinish(w http.ResponseWriter, p payload) {
	if a.config.Agents.Closed() {
		refuse(w, 503, "unavailable")
		return
	}
	ch, err := bin(p.Challenge)
	sig, err2 := bin(p.Signature)
	if err != nil || err2 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	if err := a.config.Agents.FinishEnroll(ch, sig); err != nil {
		agentError(w, err)
		return
	}
	reply(w, 204, nil)
}

// agentOrigin: an agent sends no Origin, or exactly the hub's.
func (a *API) agentOrigin(r *http.Request) bool {
	values := r.Header.Values("Origin")
	return len(values) == 0 || len(values) == 1 && values[0] == "https://"+a.config.Host
}

// transportWriter keeps the connection the upgrade hijacks: the library's
// CloseNow cannot interrupt a Close already in progress, closing this can.
type transportWriter struct {
	http.ResponseWriter
	conn net.Conn
}

func (w *transportWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.conn = conn
	}
	return conn, rw, err
}

// agentConn is an upgraded agent socket that holds one handshake place
// until done is called.
type agentConn struct {
	*websocket.Conn
	transport net.Conn
	once      sync.Once
	release   func()
	// ctx is the registry's handshake context, taken before the upgrade: the
	// kill switch and shutdown cancel it.
	ctx context.Context
}

func (c *agentConn) done() { c.once.Do(c.release) }

// takePlace holds one of source's handshake places, if it has one free.
func (a *API) takePlace(source string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.handshakes[source] >= maxAgentHandshakes {
		return false
	}
	a.handshakes[source]++
	return true
}

func (a *API) freePlace(source string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.handshakes[source]--; a.handshakes[source] <= 0 {
		delete(a.handshakes, source)
	}
}

// fail refuses the agent: a close frame, and the connection dropped within
// killPoll even if the agent never answers it. The place is freed after.
func (c *agentConn) fail() {
	timer := time.AfterFunc(killPoll, func() { _ = c.transport.Close() })
	_ = c.Close(websocket.StatusPolicyViolation, "")
	timer.Stop()
	c.done()
}

func (a *API) acceptAgent(w http.ResponseWriter, r *http.Request) *agentConn {
	if !a.agentOrigin(r) {
		refuse(w, 403, "forbidden")
		return nil
	}
	// Taken before the upgrade, so a kill or shutdown that lands now refuses here (review 148 B3).
	ctx := a.config.Agents.Context()
	if a.config.Agents.Closed() || ctx.Err() != nil {
		refuse(w, 503, "unavailable")
		return nil
	}
	source := gate.Source(r)
	if !a.takePlace(source) {
		refuse(w, 503, "unavailable")
		return nil
	}
	tw := &transportWriter{ResponseWriter: w}
	c, err := websocket.Accept(tw, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil || tw.conn == nil {
		if c != nil {
			_ = c.CloseNow()
		}
		a.freePlace(source)
		return nil
	}
	c.SetReadLimit(agentproto.MaxFrame)
	if hook := agentAcceptedHook.Load(); hook != nil {
		(*hook)()
	}
	return &agentConn{Conn: c, transport: tw.conn, release: func() { a.freePlace(source) }, ctx: ctx}
}

// handshake sends a fresh challenge and reads the agent's signed answer:
// "hello" (purpose connect, checked by Agents.Connect as it connects) or
// "stream" (purpose stream, with its stream id, checked by agentStream). It
// checks the answer's shape only, so each caller can write a refused
// signature to the audit log (review 178 F3).
func (a *API) handshake(ctx context.Context, c *agentConn, purpose agentproto.Purpose) (agentproto.Frame, []byte, []byte, bool) {
	ch, err := agents.Challenge()
	if err != nil {
		return agentproto.Frame{}, nil, nil, false
	}
	ctx, cancel := context.WithTimeout(ctx, agentHandshake)
	defer cancel()
	if c.Write(ctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "challenge", Challenge: encode(ch)})) != nil {
		return agentproto.Frame{}, nil, nil, false
	}
	kind, data, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		return agentproto.Frame{}, nil, nil, false
	}
	f, err := agentproto.Decode(data)
	if err != nil {
		return agentproto.Frame{}, nil, nil, false
	}
	sig, err := bin(f.Signature)
	if err != nil {
		return agentproto.Frame{}, nil, nil, false
	}
	switch {
	case purpose == agentproto.Connect && f.Type == "hello" && f.Stream == "":
	case purpose == agentproto.Stream && f.Type == "stream":
	default:
		return agentproto.Frame{}, nil, nil, false
	}
	return f, ch, sig, true
}

// untilKilled runs stop as soon as the kill switch is on, unless done first.
// It looks at once, then every killPoll.
func (a *API) untilKilled(done <-chan struct{}, stop func()) {
	if a.config.Devices.Counts().Killed {
		stop()
		return
	}
	tick := time.NewTicker(killPoll)
	defer tick.Stop()
	for {
		select {
		case <-done:
			return
		case <-tick.C:
			if a.config.Devices.Counts().Killed {
				stop()
				return
			}
		}
	}
}

// beat pings an agent's link once the agent has sent nothing (no frame, no
// pong) for a whole interval, until done. A request written to it that
// completed is not proof the agent is there (review 184 F1). The pong is read
// by the link's read loop, which always runs. A pong later than within means
// the agent is gone although its transport looks open (gateway-1); while
// requests are flowing to it, the pong may take up to allowance (review 184
// F2, liveness.Progress.Ping). A failed ping drops the link, as a disconnect
// does. beat never returns while the link is live.
func beat(ctx context.Context, done <-chan struct{}, every, within, allowance time.Duration, progress *liveness.Progress, ping func(context.Context) error, drop func()) {
	for {
		if !progress.Quiet(done, every) {
			return
		}
		if _, err := progress.Ping(ctx, ping, every, within, allowance); err != nil {
			drop()
			return
		}
	}
}

func (a *API) agentConnect(w http.ResponseWriter, r *http.Request) {
	c := a.acceptAgent(w, r)
	if c == nil {
		return
	}
	defer c.done()
	// Requests wait for ready, which goes only to a registered link. On any
	// exit, after the socket is closed, a waiting request goes on and fails.
	ready := make(chan struct{})
	var readyOnce sync.Once
	openReady := func() { readyOnce.Do(func() { close(ready) }) }
	defer openReady()
	defer c.CloseNow()
	// The kill switch and shutdown (Agents.CloseAll) cancel this context.
	ctx, cancel := context.WithCancel(c.ctx)
	defer cancel()
	// progress is marked by each frame read from the agent and each pong
	// (review 184 F1); each request written to it is flowing output only.
	var progress liveness.Progress
	hello, ch, sig, ok := a.handshake(ctx, c, agentproto.Connect)
	// PB item 7: the hello's owner status is absent or "<n>:<8 hex>".
	if !ok || hello.Owner != "" && !agentproto.ValidOwnerStatus(hello.Owner) {
		c.fail()
		return
	}
	// Connect checks the signature against the key enrolled now and registers
	// in one step, so a key removed meanwhile never connects or gets ready.
	link, err := a.config.Agents.Connect(hello.Machine, ch, sig, func(ctx context.Context, b []byte) error {
		select {
		case <-ready:
		case <-ctx.Done():
			return ctx.Err()
		}
		if err := c.Write(ctx, websocket.MessageText, b); err != nil {
			return err
		}
		progress.Wrote()
		return nil
	}, func() { _ = c.CloseNow() })
	if err != nil {
		if a.config.Audit != nil {
			// Unauthenticated: within the source's budget (gateway-2).
			_ = a.config.Audit.RecordAgentFrom(gate.Source(r), audit.AgentRefused, hello.Machine, audit.AgentConnectRoute, audit.NoReason)
		}
		c.fail()
		return
	}
	defer link.Close()
	link.SetOwner(hello.Owner)
	if hook := agentReadyHook.Load(); hook != nil {
		(*hook)()
	}
	wctx, wcancel := context.WithTimeout(ctx, agentHandshake)
	err = c.Write(wctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ready"}))
	wcancel()
	if err != nil {
		return
	}
	openReady()
	c.done()
	// PB item 3: the owners frame, after ready and on every change.
	link.StartOwners()
	go a.untilKilled(link.Done(), link.Close)
	every, within := a.heartbeat()
	go beat(ctx, link.Done(), every, within, a.allowance(), &progress, c.Conn.Ping, link.Close)
	for {
		kind, data, err := c.Read(ctx)
		if err != nil || kind != websocket.MessageText {
			return
		}
		progress.Mark()
		f, err := agentproto.Decode(data)
		if err != nil || !link.Deliver(f) {
			return
		}
	}
}

func (a *API) agentStream(w http.ResponseWriter, r *http.Request) {
	c := a.acceptAgent(w, r)
	if c == nil {
		return
	}
	defer c.done()
	defer c.CloseNow()
	f, ch, sig, ok := a.handshake(c.ctx, c, agentproto.Stream)
	if !ok {
		c.fail()
		return
	}
	if !a.config.Agents.Verify(agentproto.Stream, f.Machine, ch, f.Stream, sig) {
		if a.config.Audit != nil {
			// Unauthenticated: within the source's budget, as on /agent/connect.
			_ = a.config.Audit.RecordAgentFrom(gate.Source(r), audit.AgentRefused, f.Machine, audit.AgentStreamRoute, audit.NoReason)
		}
		c.fail()
		return
	}
	s, err := a.config.Agents.ClaimStream(f.Machine, f.Stream, c.Conn)
	if err != nil {
		c.fail()
		return
	}
	c.done()
	every, within := a.heartbeat()
	s.SetAllowance(a.allowance()) // review 198 F12: as /agent/connect's
	go s.Heartbeat(c.Conn.Ping, every, within)
	// The browser's socket owns the stream from here; this request only lasts
	// as long as it does, and the kill switch ends it.
	a.untilKilled(s.Done(), func() { s.Close() })
	<-s.Done()
}

// agentSocket is /ws for another machine: the agent's stream is the terminal,
// behind the same bridge and session checks as this hub's own shells.
func (a *API) agentSocket(w http.ResponseWriter, r *http.Request, sessionID, machine string, bound agentproto.Shell, owner *agents.OwnerAuth) {
	if values := r.Header.Values("Origin"); len(values) != 1 || values[0] != "https://"+a.config.Host {
		refuse(w, 403, "forbidden")
		return
	}
	s, err := a.config.Agents.OpenStreamAs(r.Context(), machine, bound, owner)
	if errors.Is(err, agents.ErrUnauthorized) {
		// PBb F1: a browser cannot read a refused upgrade's status, so the
		// agent's refusal is an upgraded socket closed with 4403, behind the
		// bridge's own checks. No stream was opened; nothing reaches the agent.
		a.config.Bridge.Refuse(sessionID, CloseOwnerUnverified, "owner_unverified").ServeHTTP(w, r)
		return
	}
	if err != nil {
		agentError(w, err)
		return
	}
	// Input is activity; once the session is over, nothing reaches the agent (R133-1).
	s.Touch = func() bool { return a.touch(sessionID) }
	defer s.Close()
	a.config.Bridge.Handler(sessionID, s).ServeHTTP(w, r)
}
