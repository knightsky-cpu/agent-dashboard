package agent

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/liveness"
	"agentdashboard/terminal/gateway/internal/shells"

	"github.com/coder/websocket"
)

const (
	handshakeTimeout = 10 * time.Second
	writeTimeout     = 10 * time.Second
	maxID            = 128
	// closeWindow bounds a close handshake with a peer that stops answering.
	closeWindow = time.Second
	// maxHandlers caps the control requests one connection serves at once.
	maxHandlers = 16
)

var errRefused = errors.New("the hub sent a frame the protocol refuses")

// Run keeps one control connection to the hub until ctx ends, dialling again
// with backoff (1 s doubling to 60 s, jittered) whenever it drops. It returns
// nil once ctx ends and every stream it opened has closed.
func (a *Agent) Run(ctx context.Context) error {
	if a.config.Shells == nil {
		return errors.New("agent: shells are required to run")
	}
	if a.config.StateDir == "" {
		return errors.New("agent: a state folder is required to run (owner.json)")
	}
	defer a.streams.Wait()
	for attempt := 0; ; {
		ready, err := a.session(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if ready {
			attempt = 0
		}
		delay := a.backoff(attempt)
		if attempt < 64 {
			attempt++
		}
		a.config.Log(fmt.Sprintf("hub connection ended (%v); retrying in %s", err, delay.Round(time.Millisecond)))
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
	}
}

// backoff is MinBackoff doubled per attempt, capped at MaxBackoff, less a
// random share of up to half of it.
func (a *Agent) backoff(attempt int) time.Duration {
	d := a.config.MaxBackoff
	if attempt < 32 {
		if x := a.config.MinBackoff << attempt; x > 0 && x < d {
			d = x
		}
	}
	if half := int64(d / 2); half > 0 {
		d -= time.Duration(a.config.Jitter(half))
	}
	return d
}

// rawConns are the transport connections one dial opened. The library's
// close handshake reads from the peer with no time limit and its CloseNow
// cannot interrupt a Close in progress; closing these ends both at once.
type rawConns struct {
	mu     sync.Mutex
	conns  []net.Conn
	closed bool
}

func (r *rawConns) add(c net.Conn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		c.Close()
		return
	}
	r.conns = append(r.conns, c)
}

func (r *rawConns) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	for _, c := range r.conns {
		c.Close()
	}
	r.conns = nil
	return nil
}

type dialFunc = func(ctx context.Context, network, addr string) (net.Conn, error)

func (r *rawConns) wrap(next dialFunc) dialFunc {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := next(ctx, network, addr)
		if err == nil {
			r.add(c)
		}
		return c, err
	}
}

// dial opens one WebSocket through its own copy of the agent's transport,
// keeping the connection underneath so a bounded close can drop it.
func (a *Agent) dial(ctx context.Context, path string) (*websocket.Conn, *rawConns, error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	raw := &rawConns{}
	t := a.transport.Clone()
	next := t.DialContext
	if next == nil && t.Dial != nil {
		d := t.Dial
		next = func(_ context.Context, network, addr string) (net.Conn, error) { return d(network, addr) }
	}
	if next == nil {
		next = (&net.Dialer{Timeout: handshakeTimeout, KeepAlive: 30 * time.Second}).DialContext
	}
	t.Dial, t.DialContext = nil, raw.wrap(next)
	if tlsNext := t.DialTLSContext; tlsNext != nil {
		t.DialTLSContext = raw.wrap(tlsNext)
	} else if d := t.DialTLS; d != nil {
		t.DialTLSContext = raw.wrap(func(_ context.Context, network, addr string) (net.Conn, error) { return d(network, addr) })
	}
	t.DialTLS = nil
	client := *a.config.Client
	client.Transport = t
	c, _, err := websocket.Dial(ctx, "wss://"+a.host+path, &websocket.DialOptions{
		HTTPClient: &client, HTTPHeader: http.Header{"Origin": {a.origin}}, CompressionMode: websocket.CompressionDisabled})
	t.CloseIdleConnections()
	if err != nil {
		raw.Close()
		return nil, nil, errors.New("cannot reach the hub")
	}
	c.SetReadLimit(agentproto.MaxFrame)
	return c, raw, nil
}

// drop ends a connection without waiting on the peer.
func drop(c *websocket.Conn, raw *rawConns) {
	raw.Close()
	c.CloseNow()
}

// same reports whether f carries exactly the fields of want: anything extra is refused.
func same(f, want agentproto.Frame) bool {
	return bytes.Equal(agentproto.Encode(f), agentproto.Encode(want))
}

// readFrame reads one strict JSON text frame within the handshake time.
func readFrame(ctx context.Context, c *websocket.Conn) (agentproto.Frame, error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	kind, b, err := c.Read(ctx)
	if err != nil {
		return agentproto.Frame{}, err
	}
	if kind != websocket.MessageText {
		return agentproto.Frame{}, errRefused
	}
	f, err := agentproto.Decode(b)
	if err != nil {
		return agentproto.Frame{}, errRefused
	}
	return f, nil
}

// answer reads the hub's challenge and sends this agent's signed answer: a
// hello for the control connection, a stream frame for a stream.
func (a *Agent) answer(ctx context.Context, c *websocket.Conn, p agentproto.Purpose, stream string) error {
	f, err := readFrame(ctx, c)
	if err != nil {
		return err
	}
	ch, ok := decode(f.Challenge)
	if !same(f, agentproto.Frame{Type: "challenge", Challenge: f.Challenge}) || !ok || len(ch) != 32 {
		return errRefused
	}
	sig, err := a.sign(p, ch, stream)
	if err != nil {
		return errRefused
	}
	reply := agentproto.Frame{Type: "hello", Machine: a.config.Machine, Signature: sig, Owner: a.ownerStatus()}
	if p == agentproto.Stream {
		reply = agentproto.Frame{Type: "stream", Machine: a.config.Machine, Stream: stream, Signature: sig}
	}
	wctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	return c.Write(wctx, websocket.MessageText, agentproto.Encode(reply))
}

// session is one control connection: handshake, then requests until either
// side ends it. ready reports whether the hub accepted this agent.
func (a *Agent) session(ctx context.Context) (ready bool, err error) {
	// owner.json is read afresh for each connection (PB: repin).
	a.ownersBegin()
	c, raw, err := a.dial(ctx, "/agent/connect")
	if err != nil {
		return false, err
	}
	defer drop(c, raw)
	if err := a.answer(ctx, c, agentproto.Connect, ""); err != nil {
		if errors.Is(err, errRefused) {
			closeWithin(c, raw, websocket.StatusPolicyViolation, func() {})
		}
		return false, err
	}
	f, err := readFrame(ctx, c)
	if err == nil && !same(f, agentproto.Frame{Type: "ready"}) {
		err = errRefused
	}
	if err != nil {
		if errors.Is(err, errRefused) {
			closeWithin(c, raw, websocket.StatusPolicyViolation, func() {})
		}
		return false, err
	}
	a.config.Log("connected to the hub")

	// The read loop's context is not ctx: cancelling a Read drops the
	// connection without a close frame, and stopping should say going-away.
	conn, cancel := context.WithCancel(context.Background())
	// The heartbeat is stopped, and has returned, before any close begins:
	// a ping must never cut a close handshake short (review 152 F1). Every
	// way out of the session runs quiet.
	beat, stopBeat := context.WithCancel(context.Background())
	// progress is marked by each frame read from the hub and each pong
	// (review 184 F1); each result written to it is flowing output only.
	var progress liveness.Progress
	var beating sync.WaitGroup
	beating.Add(1)
	go func() {
		defer beating.Done()
		a.heartbeat(beat, c, raw, &progress)
		if exit := a.beatExit.Load(); exit != nil {
			(*exit)()
		}
	}()
	quiet := func() { stopBeat(); beating.Wait() }
	defer quiet()
	stopped := make(chan struct{})
	defer close(stopped)
	go func() {
		select {
		case <-ctx.Done():
			quiet()
			closeWithin(c, raw, websocket.StatusGoingAway, cancel)
		case <-stopped:
		}
	}()
	var handlers sync.WaitGroup
	defer handlers.Wait()
	defer cancel()
	slots := make(chan struct{}, maxHandlers)
	for {
		kind, b, err := c.Read(conn)
		if err != nil {
			return true, err
		}
		progress.Mark()
		f, derr := agentproto.Decode(b)
		if kind != websocket.MessageText || derr != nil {
			quiet()
			closeWithin(c, raw, websocket.StatusPolicyViolation, cancel)
			return true, errRefused
		}
		switch f.Type {
		case "list", "create", "end", "attach":
		case "owners":
			// PB: taken in order, before any later request is read.
			if same(f, agentproto.Frame{Type: "owners", Owners: f.Owners}) {
				a.ownersFrame(f.Owners)
			}
			continue
		default:
			continue // not a request: nothing to do
		}
		if f.ID == "" || len(f.ID) > maxID {
			continue // nothing to answer to
		}
		select {
		case slots <- struct{}{}:
		default:
			// Over the cap: answer here, so a flood never queues goroutines.
			wctx, wcancel := context.WithTimeout(conn, writeTimeout)
			if c.Write(wctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "result", ID: f.ID, Error: "limit"})) == nil {
				progress.Wrote()
			}
			wcancel()
			continue
		}
		handlers.Add(1)
		go func() {
			defer handlers.Done()
			defer func() { <-slots }()
			res := a.handle(conn, f)
			wctx, wcancel := context.WithTimeout(conn, writeTimeout)
			defer wcancel()
			if c.Write(wctx, websocket.MessageText, agentproto.Encode(res)) == nil {
				progress.Wrote()
			}
		}()
	}
}

// heartbeat pings the hub once it has sent nothing (no frame, no pong) for a
// whole PingInterval, until beat ends. A result written to it that completed
// is not proof the hub is there (review 184 F1, as the hub does). Any failed
// ping drops the connection at once, which ends the read loop, and Run dials
// again: a pong later than PingTimeout (a hub restarted behind a relayed
// path), or than PingAllowance while results are flowing to the hub (review
// 184 F2, liveness.Progress.Ping), and also the library's own 5 s
// control-write timeout while a stalled write holds the socket and no result
// has completed for an interval. The pong is read by the session's read loop,
// which is always running while the session lasts. Stopping cancels beat
// before any close begins, and a ping that fails for that reason drops
// nothing: the close handshake is the session's own (review 152 F1).
func (a *Agent) heartbeat(beat context.Context, c *websocket.Conn, raw *rawConns, progress *liveness.Progress) {
	for {
		if !progress.Quiet(beat.Done(), a.config.PingInterval) {
			return
		}
		_, err := progress.Ping(beat, c.Ping, a.config.PingInterval, a.config.PingTimeout, a.config.PingAllowance)
		if err == nil {
			continue
		}
		if beat.Err() != nil {
			return
		}
		// A connection the hub already closed cleanly is not a silent hub;
		// dropping what is left of it changes nothing.
		if !errors.Is(err, net.ErrClosed) {
			a.config.Log("the hub did not answer a ping")
		}
		drop(c, raw)
		return
	}
}

// handle answers one request. conn ends with the control connection, and so
// does a stream attached under it (FT2c, review 201 F5).
func (a *Agent) handle(conn context.Context, f agentproto.Frame) agentproto.Frame {
	res := agentproto.Frame{Type: "result", ID: f.ID}
	fail := func(code string) agentproto.Frame { res.Error = code; return res }
	m := a.config.Shells
	switch f.Type {
	case "list":
		if !same(f, agentproto.Frame{Type: f.Type, ID: f.ID}) {
			return fail("bad_request")
		}
		list, err := m.List(conn)
		if err != nil {
			return fail(code(err))
		}
		for _, s := range list {
			res.Shells = append(res.Shells, agentproto.Shell{Name: s.Name, ID: s.ID, Attached: s.Attached, Session: s.Session, Server: s.Server})
		}
		return res
	case "create":
		if !same(f, agentproto.Frame{Type: f.Type, ID: f.ID, Name: f.Name}) || (f.Name != "" && !shells.Valid(f.Name)) {
			return fail("bad_request")
		}
		s, err := m.CreateShell(conn, f.Name)
		if err != nil {
			return fail(code(err))
		}
		res.Name, res.ShellID = s.Name, s.ID
		return res
	case "end":
		// TH1-7: shellId is optional; when given it must be a valid id and
		// it must match the named shell, or nothing is ended.
		if !same(f, agentproto.Frame{Type: f.Type, ID: f.ID, Name: f.Name, ShellID: f.ShellID, Pass: f.Pass, Proof: f.Proof, Tab: f.Tab}) || !shells.Valid(f.Name) ||
			f.ShellID != "" && !shells.ValidID(f.ShellID) {
			return fail("bad_request")
		}
		// PB: only the owner, through a pinned key's pass and its tab.
		if !a.authorize(f, "end", f.Name) {
			return fail("unauthorized")
		}
		if err := m.End(conn, f.Name, f.ShellID); err != nil {
			return fail(code(err))
		}
		return res
	case "attach":
		// The hub names the binding of the ticket: tmux's server pid, the
		// session id and the shell id (FT2b, FT2c: reviews 198 F2, 201 F4).
		// Only exactly that shell is attached, by its session id, and it is
		// checked again before the PTY starts.
		bound := shells.Shell{Name: f.Name, ID: f.ShellID, Session: f.Session, Server: f.Server}
		if !same(f, agentproto.Frame{Type: f.Type, ID: f.ID, Name: f.Name, Stream: f.Stream, Session: f.Session, ShellID: f.ShellID, Server: f.Server, Pass: f.Pass, Proof: f.Proof, Tab: f.Tab}) || !shells.Valid(f.Name) || !agentproto.ValidStream(f.Stream) ||
			!shells.ValidSession(f.Session) || !shells.ValidID(f.ShellID) || !shells.ValidServer(f.Server) {
			return fail("bad_request")
		}
		// PB: only the owner, through a pinned key's pass and its tab.
		if !a.authorize(f, "attach", f.Name) {
			return fail("unauthorized")
		}
		if !m.Verify(conn, bound) {
			return fail("not_found")
		}
		if err := a.attach(conn, bound, f.Stream); errors.Is(err, errStreams) {
			return fail("limit")
		} else if err != nil {
			return fail("unavailable")
		}
		return res
	}
	return fail("bad_request")
}

func code(err error) string {
	switch {
	case errors.Is(err, shells.ErrName):
		return "bad_request"
	case errors.Is(err, shells.ErrLimit):
		return "limit"
	case errors.Is(err, shells.ErrNotFound):
		return "not_found"
	}
	return "unavailable"
}
