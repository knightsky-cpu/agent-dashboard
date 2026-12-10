// Package wsterm bridges an already-authorised session to a terminal. It does
// not authenticate requests or mint sessions; those are the HTTP gate's job.
package wsterm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"agentdashboard/terminal/gateway/internal/liveness"

	"github.com/coder/websocket"
)

const (
	maxMessage  = 64 * 1024
	outputRead  = 16 * 1024
	batchWindow = 2 * time.Millisecond
	closeWindow = 250 * time.Millisecond
	// maxQueued and maxQueuedFrames bound the client input waiting for the
	// terminal, as the agent's A3 does. A terminal whose program stops reading
	// blocks its writer; past these bounds the stream ends instead.
	maxQueued       = 1 << 20
	maxQueuedFrames = 1024
	// PingInterval and PingTimeout pace the server's heartbeat on each
	// socket: a pong later than PingTimeout ends it (gateway-1).
	PingInterval = 15 * time.Second
	PingTimeout  = 10 * time.Second
	// Window is the most output written to a phone beyond its last ack
	// (FT2b, review 198 F1): in flight end to end, so a ping never queues
	// behind more, however large the kernel's or a proxy's buffers grow.
	Window = 256 << 10
)

// Delivered is implemented by a terminal that wants to know how much of its
// output the bridge has written on to the phone (agents.Stream acks its
// agent from it, FT2b).
type Delivered interface{ Delivered(n int) }

// Gate is checked immediately before each message's bytes or control action
// can reach the terminal, and before each outbound data frame.
// Wire session.OnEnd to Bridge.End for immediate closure of idle sockets.
type Gate interface{ Allowed(sessionID string) bool }

// Close must interrupt blocked Read and Write calls and drain the underlying
// PTY within a bounded time. The terminal process package satisfies this seam.
type Terminal interface {
	io.ReadWriteCloser
	Resize(rows, cols uint16) error
}

type Bridge struct {
	origin   string
	pattern  string
	gate     Gate
	mu       sync.Mutex
	stopped  bool
	sockets  map[*socket]struct{}
	requests sync.WaitGroup
	// pingEvery, pongWithin and pongAllowance, guarded by mu, pace the
	// heartbeat; a test may shorten them.
	pingEvery, pongWithin, pongAllowance time.Duration
	// pings counts the heartbeat pings sent, so tests can show they ran.
	pings atomic.Int64
}

func New(origin string, gate Gate) (*Bridge, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.ContainsAny(origin, "*?\\") || gate == nil {
		return nil, errors.New("an exact HTTP origin and session gate are required")
	}
	// OriginPatterns is a glob API. Escape IPv6 brackets rather than making
	// them a character class. The exact header check below is also required:
	// the library allows a matching request Host regardless of the scheme.
	pattern := strings.NewReplacer("[", "\\[", "]", "\\]").Replace(origin)
	return &Bridge{origin: origin, pattern: pattern, gate: gate, sockets: make(map[*socket]struct{}), pingEvery: PingInterval, pongWithin: PingTimeout, pongAllowance: liveness.Allowance}, nil
}

// Handler binds one terminal to one accepted socket. The caller retains the
// terminal if the upgrade is rejected; ownership transfers on acceptance.
func (b *Bridge) Handler(sessionID string, terminal Terminal) http.Handler {
	var used atomic.Bool
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if terminal == nil || !b.admits(r, sessionID) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !used.CompareAndSwap(false, true) {
			http.Error(w, "terminal already attached", http.StatusConflict)
			return
		}
		if !b.enter(w) {
			return
		}
		defer b.requests.Done()
		upgradeWriter := &captureWriter{ResponseWriter: w}
		conn, err := websocket.Accept(upgradeWriter, r, b.acceptOptions())
		if err != nil {
			used.Store(false)
			return
		}
		conn.SetReadLimit(maxMessage)
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		s := newSocket(b, sessionID, terminal, conn, upgradeWriter.conn, ctx, cancel)
		b.mu.Lock()
		b.sockets[s] = struct{}{}
		stopped := b.stopped
		every, within, allowance := b.pingEvery, b.pongWithin, b.pongAllowance
		b.mu.Unlock()
		defer func() { b.mu.Lock(); delete(b.sockets, s); b.mu.Unlock() }()
		if stopped {
			s.stop(websocket.StatusGoingAway)
		} else {
			s.allowed()
		}
		chunks := make(chan outputChunk) // No unbounded application output queue.
		var workers sync.WaitGroup
		workers.Add(6)
		ping := func(ctx context.Context) error { b.pings.Add(1); return conn.Ping(ctx) }
		go func() { defer workers.Done(); s.heartbeat(ping, every, within, allowance) }()
		go func() { defer workers.Done(); s.readInput() }()
		go func() { defer workers.Done(); s.writeInput() }()
		go func() { defer workers.Done(); s.readOutput(chunks) }()
		go func() { defer workers.Done(); s.writeOutput(chunks) }()
		go func() {
			defer workers.Done()
			select {
			case <-ctx.Done():
				s.stop(websocket.StatusGoingAway)
			case <-s.closed:
			}
		}()
		<-s.closed
		workers.Wait()
		<-s.terminalDone
	})
}

// Refuse answers a request the caller will not bridge with a socket that is
// upgraded and then closed at once with code and reason (PBb F1): a browser
// cannot read the status of a refused upgrade, but it can read a close code.
// It admits exactly what Handler admits (exact origin, live session, not
// shut down), with the same accept options and read limit; nothing else is
// sent, and a peer that never answers the close is dropped after closeWindow.
func (b *Bridge) Refuse(sessionID string, code websocket.StatusCode, reason string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !b.admits(r, sessionID) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !b.enter(w) {
			return
		}
		defer b.requests.Done()
		upgradeWriter := &captureWriter{ResponseWriter: w}
		conn, err := websocket.Accept(upgradeWriter, r, b.acceptOptions())
		if err != nil {
			return
		}
		conn.SetReadLimit(maxMessage)
		timer := time.AfterFunc(closeWindow, func() {
			if upgradeWriter.conn != nil {
				_ = upgradeWriter.conn.Close()
			}
		})
		defer timer.Stop()
		_ = conn.Close(code, reason)
	})
}

// admits is the check before any upgrade: exactly the bridge's origin, once,
// and a session the gate allows.
func (b *Bridge) admits(r *http.Request, sessionID string) bool {
	origins := r.Header.Values("Origin")
	return len(origins) == 1 && origins[0] == b.origin && sessionID != "" && b.gate.Allowed(sessionID)
}

// enter counts a request Shutdown waits for, or answers 503 once it began.
func (b *Bridge) enter(w http.ResponseWriter) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		http.Error(w, "gateway shutting down", http.StatusServiceUnavailable)
		return false
	}
	b.requests.Add(1)
	return true
}

// acceptOptions are every upgrade's: the exact origin pattern, no compression.
func (b *Bridge) acceptOptions() *websocket.AcceptOptions {
	return &websocket.AcceptOptions{OriginPatterns: []string{b.pattern}, CompressionMode: websocket.CompressionDisabled}
}

// End is the session table's OnEnd callback: revoke, rotation and expiry all
// end every socket for that session, including a socket with no traffic.
func (b *Bridge) End(sessionID string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for s := range b.sockets {
		if s.id == sessionID {
			s.stop(websocket.StatusPolicyViolation)
		}
	}
}

func (b *Bridge) Shutdown(ctx context.Context) error {
	b.mu.Lock()
	b.stopped = true
	for s := range b.sockets {
		s.stop(websocket.StatusGoingAway)
	}
	b.mu.Unlock()
	done := make(chan struct{})
	go func() { b.requests.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Capture the accepted transport: the library's CloseNow cannot interrupt
// a Close already in progress. Closing this connection enforces closeWindow.
type captureWriter struct {
	http.ResponseWriter
	conn net.Conn
}

func (w *captureWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.conn = conn
	}
	return conn, rw, err
}

// Narrow transport seam lets control-path tests run without a listener.
type socketConnection interface {
	Read(context.Context) (websocket.MessageType, []byte, error)
	Write(context.Context, websocket.MessageType, []byte) error
	Close(websocket.StatusCode, string) error
	CloseNow() error
}

// Only readInput reads the client, and it never touches the terminal: input
// and resizes go, in order, through a bounded queue to writeInput, the one
// goroutine that does. A terminal that stops draining blocks only that writer,
// so a close or a revocation is still seen, and ending the stream closes the
// terminal, which fails the blocked write.
type socket struct {
	bridge       *Bridge
	id           string
	terminal     Terminal
	conn         socketConnection
	transport    io.Closer
	ctx          context.Context
	cancel       context.CancelFunc
	once         sync.Once
	stopping     chan struct{}
	closed       chan struct{}
	terminalDone chan struct{}
	queue        chan inputItem // client input for writeInput, in arrival order
	queued       atomic.Int64   // bytes in queue or being written
	// progress is marked by each frame read from the client and each pong
	// (review 184 F1); each output write that completes is recorded as
	// flowing output, which is not progress.
	progress liveness.Progress
	// sent counts the output bytes handed to the socket, acked the
	// client's last ack (cumulative bytes received); acks wakes a writer
	// waiting for room in the window (FT2b).
	sent, acked atomic.Int64
	acks        chan struct{}
}

// inputItem is one client frame for the terminal: a resize when rows is set,
// else bytes.
type inputItem struct {
	b          []byte
	rows, cols uint16
}

func newSocket(b *Bridge, id string, terminal Terminal, conn socketConnection, transport io.Closer, ctx context.Context, cancel context.CancelFunc) *socket {
	return &socket{bridge: b, id: id, terminal: terminal, conn: conn, transport: transport, ctx: ctx, cancel: cancel, stopping: make(chan struct{}), closed: make(chan struct{}), terminalDone: make(chan struct{}), queue: make(chan inputItem, maxQueuedFrames), acks: make(chan struct{}, 1)}
}

func (s *socket) stop(code websocket.StatusCode) {
	s.once.Do(func() {
		close(s.stopping)
		go func() { defer close(s.terminalDone); _ = s.terminal.Close() }()
		go func() {
			// A peer that stops reading must not delay revocation or shutdown.
			timer := time.AfterFunc(closeWindow, func() {
				s.cancel()
				if s.transport != nil {
					_ = s.transport.Close()
				}
			})
			_ = s.conn.Close(code, "")
			timer.Stop()
			s.cancel()
			close(s.closed)
		}()
	})
}

func (s *socket) allowed() bool {
	select {
	case <-s.stopping:
		return false
	default:
	}
	if !s.bridge.gate.Allowed(s.id) {
		s.stop(websocket.StatusPolicyViolation)
		return false
	}
	return true
}

// heartbeat pings the client once it has sent nothing (no frame, no pong)
// for a whole interval, until the stream stops. Output writes that complete
// are not proof the phone is there: the kernel or the tailscale serve proxy
// takes them (review 184 F1). The pong is read by readInput, which always
// runs. A pong later than within means the client is gone although its
// transport looks open (gateway-1); while output is flowing to it, the pong
// may take up to allowance, since the ping waits behind that output for a
// slow but healthy phone (review 184 F2, liveness.Progress.Ping). A failed
// ping ends the stream, which closes the terminal as a normal disconnect
// does; the browser reconnects to the same tmux session. The heartbeat never
// returns while the socket is live.
func (s *socket) heartbeat(ping func(context.Context) error, every, within, allowance time.Duration) {
	for {
		if !s.progress.Quiet(s.stopping, every) {
			return
		}
		// The allowance follows the window: output not yet acked sits ahead
		// of the ping (FT2c, review 201 F1).
		if err := s.progress.PingQueued(s.ctx, ping, within, allowance, s.unacked); err != nil {
			s.stop(websocket.StatusGoingAway)
			return
		}
	}
}

func (s *socket) readInput() {
	for s.allowed() {
		kind, data, err := s.conn.Read(s.ctx)
		if err != nil {
			s.stop(websocket.StatusNormalClosure)
			return
		}
		s.progress.Mark()
		// Read assembles a fragmented message without touching the terminal.
		// Recheck after its final fragment, before acting on any of its bytes.
		if !s.allowed() {
			return
		}
		var in inputItem
		if kind == websocket.MessageText {
			c, err := controlMessage(data)
			if err != nil {
				s.stop(websocket.StatusPolicyViolation)
				return
			}
			if c.ack {
				if !s.ack(c.bytes) {
					s.stop(websocket.StatusPolicyViolation)
					return
				}
				continue
			}
			in = inputItem{rows: c.rows, cols: c.cols}
		} else if len(data) == 0 {
			continue
		} else {
			in = inputItem{b: data}
		}
		if !s.allowed() {
			return
		}
		if !s.enqueue(in) {
			// The terminal is not draining its input (the lead's A3 decision).
			s.stop(websocket.StatusGoingAway)
			return
		}
	}
}

// ack takes the client's cumulative count of output bytes received. It may
// repeat the last count, never fall below it, and never exceed what was
// handed to the socket; otherwise it reports false.
func (s *socket) ack(n uint64) bool {
	if n > uint64(s.sent.Load()) || int64(n) < s.acked.Load() {
		return false
	}
	s.acked.Store(int64(n))
	select {
	case s.acks <- struct{}{}:
	default:
	}
	return true
}

// unacked reports output handed to the socket that the client has not yet
// acked.
func (s *socket) unacked() bool { return s.sent.Load() > s.acked.Load() }

// room waits until n more output bytes fit in the window, or the stream
// stops (false). While it waits, writeOutput takes no more output, so the
// terminal's reader blocks: back-pressure into tmux.
func (s *socket) room(n int) bool {
	for s.sent.Load()+int64(n)-s.acked.Load() > Window {
		select {
		case <-s.stopping:
			return false
		case <-s.acks:
		}
	}
	return true
}

// enqueue hands one frame to writeInput without waiting; it reports false when
// the queue is full.
func (s *socket) enqueue(in inputItem) bool {
	n := int64(len(in.b))
	if s.queued.Load()+n > maxQueued {
		return false
	}
	s.queued.Add(n)
	select {
	case s.queue <- in:
		return true
	default:
		s.queued.Add(-n)
		return false
	}
}

// writeInput applies the queued resizes and input to the terminal in order
// until the stream stops. The gate is checked before each action reaches the
// terminal; once stopping, no queued frame is taken. A failed write or resize
// ends the stream.
func (s *socket) writeInput() {
	for {
		var in inputItem
		select {
		case <-s.stopping:
			return
		case in = <-s.queue:
		}
		if in.rows != 0 {
			if !s.allowed() {
				return
			}
			if err := s.terminal.Resize(in.rows, in.cols); err != nil {
				s.stop(websocket.StatusGoingAway)
				return
			}
			continue
		}
		for data := in.b; len(data) > 0; {
			if !s.allowed() {
				return
			}
			n, err := s.terminal.Write(data)
			if n < 0 || n > len(data) || err != nil || n == 0 {
				s.stop(websocket.StatusGoingAway)
				return
			}
			data = data[n:]
		}
		s.queued.Add(-int64(len(in.b)))
	}
}

// control is one text frame from the client: a resize, or an ack.
type control struct {
	ack        bool
	bytes      uint64
	rows, cols uint16
}

// controlMessage reads one control message exactly: {"type":"resize",
// "rows":R,"cols":C} with R and C from 1 to 1000, or {"type":"ack",
// "bytes":N} with N a non-negative integer that fits an int64 (FT2b). No
// other field, no second value.
func controlMessage(data []byte) (control, error) {
	var value struct {
		Type  string  `json:"type"`
		Rows  *uint16 `json:"rows"`
		Cols  *uint16 `json:"cols"`
		Bytes *uint64 `json:"bytes"`
	}
	if len(data) > 1024 {
		return control{}, errors.New("control message too large")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return control{}, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return control{}, errors.New("invalid control")
	}
	switch value.Type {
	case "resize":
		if value.Bytes != nil || value.Rows == nil || value.Cols == nil || *value.Rows == 0 || *value.Cols == 0 || *value.Rows > 1000 || *value.Cols > 1000 {
			return control{}, errors.New("invalid resize control")
		}
		return control{rows: *value.Rows, cols: *value.Cols}, nil
	case "ack":
		if value.Bytes == nil || value.Rows != nil || value.Cols != nil || *value.Bytes > math.MaxInt64 {
			return control{}, errors.New("invalid ack control")
		}
		return control{ack: true, bytes: *value.Bytes}, nil
	}
	return control{}, errors.New("invalid control")
}

type outputChunk struct {
	data []byte
	err  error
}

func (s *socket) readOutput(chunks chan<- outputChunk) {
	for s.allowed() {
		data := make([]byte, outputRead)
		n, err := s.terminal.Read(data)
		select {
		case chunks <- outputChunk{data[:n], err}:
		case <-s.stopping:
			return
		}
		if err != nil {
			return
		}
	}
}

func (s *socket) writeOutput(chunks <-chan outputChunk) {
	buffer := make([]byte, 0, maxMessage)
	timer := time.NewTimer(batchWindow)
	timer.Stop()
	defer timer.Stop()
	var tick <-chan time.Time
	flush := func() bool {
		if len(buffer) == 0 {
			return true
		}
		if !s.room(len(buffer)) || !s.allowed() {
			return false
		}
		s.sent.Add(int64(len(buffer)))
		if err := s.conn.Write(s.ctx, websocket.MessageBinary, buffer); err != nil {
			s.stop(websocket.StatusGoingAway)
			return false
		}
		s.progress.Wrote()
		if d, ok := s.terminal.(Delivered); ok {
			d.Delivered(len(buffer))
		}
		buffer = buffer[:0]
		timer.Stop()
		tick = nil
		return true
	}
	for {
		select {
		case <-s.stopping:
			return
		case chunk := <-chunks:
			if len(buffer)+len(chunk.data) > maxMessage && !flush() {
				return
			}
			buffer = append(buffer, chunk.data...)
			if chunk.err != nil {
				if !flush() {
					return
				}
				if errors.Is(chunk.err, io.EOF) {
					s.stop(websocket.StatusNormalClosure)
				} else {
					s.stop(websocket.StatusGoingAway)
				}
				return
			}
			if len(buffer) == maxMessage {
				if !flush() {
					return
				}
			} else if len(buffer) > 0 && tick == nil {
				timer.Reset(batchWindow)
				tick = timer.C
			}
		case <-tick:
			if !flush() {
				return
			}
		}
	}
}
