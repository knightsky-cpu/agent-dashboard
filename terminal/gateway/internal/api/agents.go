package api

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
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
)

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
			reply(w, 200, map[string]any{"machine": machine, "max": shells.Max, "shells": list})
			return
		}
		name, err := a.config.Agents.Create(r.Context(), machine, p.Name)
		if err != nil {
			agentError(w, err)
			return
		}
		reply(w, 201, map[string]any{"name": name})
	case "/api/shells/end":
		if err := a.config.Agents.End(r.Context(), machine, p.Name); err != nil {
			agentError(w, err)
			return
		}
		reply(w, 204, nil)
	case "/api/ticket":
		if !shells.Valid(p.Shell) {
			refuse(w, 400, "bad_request")
			return
		}
		ok, err := a.config.Agents.Exists(r.Context(), machine, p.Shell)
		if err != nil {
			agentError(w, err)
			return
		}
		if !ok {
			refuse(w, 404, "not_found")
			return
		}
		a.mintTicket(w, sessionID, machine, p.Shell)
	}
}

func (a *API) agentEnroll(w http.ResponseWriter, p payload) {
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

func (a *API) acceptAgent(w http.ResponseWriter, r *http.Request) *websocket.Conn {
	if !a.agentOrigin(r) {
		refuse(w, 403, "forbidden")
		return nil
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return nil
	}
	c.SetReadLimit(agentproto.MaxFrame)
	return c
}

// closeSoon sends a close frame but never waits on the peer for long.
func closeSoon(c *websocket.Conn, code websocket.StatusCode) {
	done := make(chan struct{})
	go func() { _ = c.Close(code, ""); close(done) }()
	select {
	case <-done:
	case <-time.After(killPoll):
		_ = c.CloseNow()
	}
}

// handshake sends a fresh challenge and checks the agent's signed answer:
// "hello" (purpose connect) or "stream" (purpose stream, with its stream id).
func (a *API) handshake(ctx context.Context, c *websocket.Conn, purpose agentproto.Purpose) (agentproto.Frame, bool) {
	ch, err := agents.Challenge()
	if err != nil {
		return agentproto.Frame{}, false
	}
	ctx, cancel := context.WithTimeout(ctx, agentHandshake)
	defer cancel()
	if c.Write(ctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "challenge", Challenge: encode(ch)})) != nil {
		return agentproto.Frame{}, false
	}
	kind, data, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		return agentproto.Frame{}, false
	}
	f, err := agentproto.Decode(data)
	if err != nil {
		return agentproto.Frame{}, false
	}
	sig, err := bin(f.Signature)
	want := "hello"
	if purpose == agentproto.Stream {
		want = "stream"
	}
	if err != nil || f.Type != want || !a.config.Agents.Verify(purpose, f.Machine, ch, f.Stream, sig) {
		return agentproto.Frame{}, false
	}
	return f, true
}

// untilKilled runs stop as soon as the kill switch is on, unless done first.
func (a *API) untilKilled(done <-chan struct{}, stop func()) {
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

func (a *API) agentConnect(w http.ResponseWriter, r *http.Request) {
	c := a.acceptAgent(w, r)
	if c == nil {
		return
	}
	defer c.CloseNow()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hello, ok := a.handshake(ctx, c, agentproto.Connect)
	if !ok {
		closeSoon(c, websocket.StatusPolicyViolation)
		return
	}
	wctx, wcancel := context.WithTimeout(ctx, agentHandshake)
	err := c.Write(wctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ready"}))
	wcancel()
	if err != nil {
		return
	}
	link, err := a.config.Agents.Connect(hello.Machine, func(ctx context.Context, b []byte) error {
		return c.Write(ctx, websocket.MessageText, b)
	}, func() { _ = c.CloseNow() })
	if err != nil {
		closeSoon(c, websocket.StatusPolicyViolation)
		return
	}
	defer link.Close()
	go a.untilKilled(link.Done(), link.Close)
	for {
		kind, data, err := c.Read(ctx)
		if err != nil || kind != websocket.MessageText {
			return
		}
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
	defer c.CloseNow()
	f, ok := a.handshake(context.Background(), c, agentproto.Stream)
	if !ok {
		closeSoon(c, websocket.StatusPolicyViolation)
		return
	}
	s, err := a.config.Agents.ClaimStream(f.Machine, f.Stream, c)
	if err != nil {
		closeSoon(c, websocket.StatusPolicyViolation)
		return
	}
	// The browser's socket owns the stream from here; this request only lasts
	// as long as it does, and the kill switch ends it.
	a.untilKilled(s.Done(), func() { s.Close() })
	<-s.Done()
}

// agentSocket is /ws for another machine: the agent's stream is the terminal,
// behind the same bridge and session checks as this hub's own shells.
func (a *API) agentSocket(w http.ResponseWriter, r *http.Request, sessionID, machine, name string) {
	if values := r.Header.Values("Origin"); len(values) != 1 || values[0] != "https://"+a.config.Host {
		refuse(w, 403, "forbidden")
		return
	}
	s, err := a.config.Agents.OpenStream(r.Context(), machine, name)
	if err != nil {
		agentError(w, err)
		return
	}
	s.Touch = func() { a.config.Sessions.Touch(sessionID) }
	defer s.Close()
	a.config.Bridge.Handler(sessionID, s).ServeHTTP(w, r)
}
