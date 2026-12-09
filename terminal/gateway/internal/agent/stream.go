package agent

import (
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/liveness"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

const (
	// maxInput caps one hub-to-agent stream message, as the gateway's /ws does.
	maxInput = 64 << 10
	// outputRead is one PTY read sent as one binary frame.
	outputRead = 32 << 10
	maxSize    = 1000
	// maxStreams caps the agent's open streams: two viewers per shell.
	maxStreams = 2 * shells.Max
	// maxQueued and maxQueuedFrames bound the hub input waiting for a PTY.
	// A PTY whose program stops reading fills its own input buffer and then
	// blocks every write: past these bounds the stream ends instead.
	maxQueued       = 1 << 20
	maxQueuedFrames = 1024
	// window is the most stream output sent beyond the hub's last ack
	// (FT2b, review 198 F1): the hub acks once it has written the output on
	// to the phone, so output in flight end to end stays bounded.
	window = 256 << 10
)

var errStreams = errors.New("the agent has as many streams open as it allows")

// attach opens one stream to the hub for an existing shell, named by tmux's
// own session id: dial, prove the stream id with the agent key, then pipe in
// the background until either side ends it. conn, the control link the
// attach came on, bounds both the handshake and the stream's life: a stream
// ends with its control link (FT2c, review 201 F5). A stream holds one of
// maxStreams slots from before its dial until it ends.
func (a *Agent) attach(conn context.Context, bound shells.Shell, stream string) (err error) {
	select {
	case a.slots <- struct{}{}:
	default:
		return errStreams
	}
	release := func() { <-a.slots }
	defer func() {
		if err != nil {
			release()
		}
	}()
	argv, err := a.config.Shells.AttachSession(bound.Session)
	if err != nil {
		return err
	}
	c, raw, err := a.dial(conn, "/agent/stream")
	if err != nil {
		return err
	}
	if err := a.answer(conn, c, agentproto.Stream, stream); err != nil {
		if errors.Is(err, errRefused) {
			closeWithin(c, raw, websocket.StatusPolicyViolation, func() {})
		}
		drop(c, raw)
		return err
	}
	c.SetReadLimit(maxInput)
	ctx, cancel := context.WithCancel(context.Background())
	beat, stopBeat := context.WithCancel(context.Background())
	p := &pipe{a: a, c: c, raw: raw, argv: argv, bound: bound, ctx: ctx, cancel: cancel,
		beat: beat, stopBeat: stopBeat,
		queue: make(chan inputItem, maxQueuedFrames), done: make(chan struct{}), acks: make(chan struct{}, 1)}
	a.streams.Add(1)
	go func() {
		defer a.streams.Done()
		defer release()
		p.run(conn)
	}()
	return nil
}

// pipe is one attached stream. Its PTY starts on the first resize, like the
// gateway's lazyTerminal, so an abandoned stream never runs a command.
//
// Only input reads the hub, and it never touches the PTY after starting it:
// later resizes and all input go, in order, through a bounded queue to one
// writer goroutine. A PTY that stops draining blocks only that writer, so the
// hub closing the stream is still seen, and ending the stream closes the PTY,
// which fails the blocked write.
type pipe struct {
	a      *Agent
	c      *websocket.Conn
	raw    *rawConns
	argv   []string
	bound  shells.Shell    // checked again just before the PTY starts (FT2c)
	ctx    context.Context // the read context: cancelling it drops the transport
	cancel context.CancelFunc

	queue  chan inputItem // hub input for the writer, in arrival order
	queued atomic.Int64   // bytes in queue or being written
	done   chan struct{}  // closed when the stream ends: the writer stops

	// sent counts the output bytes handed to the hub, acked the hub's last
	// ack; acks wakes send waiting for room in the window (FT2b).
	sent, acked atomic.Int64
	acks        chan struct{}

	// progress is marked by each frame read from the hub and each pong; the
	// heartbeat pings the hub once it has been quiet for an interval, and
	// ends the stream when no pong comes (FT2c, review 201 F5). beat bounds
	// the heartbeat, which has returned before the close handshake begins.
	progress liveness.Progress
	beat     context.Context
	stopBeat context.CancelFunc
	beating  sync.WaitGroup

	mu       sync.Mutex
	terminal Terminal
	ended    bool
	pumps    sync.WaitGroup // the PTY's reader and writer goroutines
	closing  sync.WaitGroup
	once     sync.Once
}

// inputItem is one hub frame for the PTY: a resize when rows is set, else bytes.
type inputItem struct {
	b          []byte
	rows, cols uint16
}

func (p *pipe) run(run context.Context) {
	defer p.cancel()
	p.beating.Add(1)
	go func() {
		defer p.beating.Done()
		p.heartbeat()
		if exit := streamBeatExit.Load(); exit != nil {
			(*exit)()
		}
	}()
	stopped := make(chan struct{})
	go func() {
		select {
		case <-run.Done():
			p.end(websocket.StatusGoingAway)
		case <-stopped:
		}
	}()
	code := p.input()
	close(stopped)
	p.end(code)
	p.pumps.Wait()
	p.closing.Wait()
}

// input reads the hub's frames until the stream ends and returns the close
// code to send: binary is PTY input, text is a resize control only.
func (p *pipe) input() websocket.StatusCode {
	for {
		kind, b, err := p.c.Read(p.ctx)
		if err != nil {
			// The stream is over and the reader may sit mid-frame: a close
			// handshake now would read the rest with no limit, so drop it.
			p.raw.Close()
			return websocket.StatusNormalClosure
		}
		p.progress.Mark()
		if kind == websocket.MessageText {
			f, err := agentproto.Decode(b)
			if err == nil && f.Type == "ack" {
				if !same(f, agentproto.Frame{Type: "ack", Bytes: f.Bytes}) || !p.ack(f.Bytes) {
					return websocket.StatusPolicyViolation
				}
				continue
			}
			if err != nil || !same(f, agentproto.Frame{Type: "resize", Rows: f.Rows, Cols: f.Cols}) ||
				f.Rows == 0 || f.Cols == 0 || f.Rows > maxSize || f.Cols > maxSize {
				return websocket.StatusPolicyViolation
			}
			started, err := p.start(f.Rows, f.Cols)
			if err != nil {
				return websocket.StatusGoingAway
			}
			if !started && !p.enqueue(inputItem{rows: f.Rows, cols: f.Cols}) {
				return websocket.StatusGoingAway
			}
			continue
		}
		p.mu.Lock()
		t := p.terminal
		p.mu.Unlock()
		if t == nil {
			return websocket.StatusPolicyViolation // input before the first resize
		}
		if !p.enqueue(inputItem{b: b}) {
			return websocket.StatusGoingAway // the PTY is not draining its input
		}
	}
}

// ack takes the hub's cumulative count of output bytes it has written on.
// It may repeat the last count, never fall below it, and never exceed what
// was sent; otherwise it reports false.
func (p *pipe) ack(n uint64) bool {
	if n > uint64(p.sent.Load()) || int64(n) < p.acked.Load() {
		return false
	}
	p.acked.Store(int64(n))
	select {
	case p.acks <- struct{}{}:
	default:
	}
	return true
}

// room waits until n more output bytes fit in the window, or the stream
// ends (false). While it waits, the PTY is not read: back-pressure into tmux.
func (p *pipe) room(n int) bool {
	for p.sent.Load()+int64(n)-p.acked.Load() > window {
		select {
		case <-p.done:
			return false
		case <-p.acks:
		}
	}
	return true
}

// start starts the PTY, with its reader and writer, on the first resize and
// reports whether it did; later resizes are left to the caller to queue.
func (p *pipe) start(rows, cols uint16) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended {
		return false, io.ErrClosedPipe
	}
	if p.terminal != nil {
		return false, nil
	}
	// However late the first resize, the shell must still be exactly the
	// one bound (FT2c, review 201 F4).
	if !p.a.config.Shells.Verify(p.ctx, p.bound) {
		return false, errors.New("the shell is no longer the one bound")
	}
	t, err := p.a.config.Start(p.ctx, p.argv, term.Options{Rows: rows, Cols: cols})
	if err != nil {
		return false, err
	}
	p.terminal = t
	p.pumps.Add(2)
	go func() {
		defer p.pumps.Done()
		p.send(t)
	}()
	go func() {
		defer p.pumps.Done()
		p.write(t)
	}()
	return true, nil
}

// enqueue hands one frame to the writer without waiting; it reports false
// when the queue is full, which means the PTY is not draining its input.
func (p *pipe) enqueue(in inputItem) bool {
	n := int64(len(in.b))
	if p.queued.Load()+n > maxQueued {
		return false
	}
	p.queued.Add(n)
	select {
	case p.queue <- in:
		return true
	default:
		p.queued.Add(-n)
		return false
	}
}

// write applies the queued resizes and input to the PTY in order until the
// stream ends. A failed write or resize ends the stream.
func (p *pipe) write(t Terminal) {
	for {
		var in inputItem
		select {
		case <-p.done:
			return
		case in = <-p.queue:
		}
		// The stream may have ended while a frame was waiting: done wins, and
		// nothing queued reaches the PTY after it (review 152 F6).
		select {
		case <-p.done:
			return
		default:
		}
		if in.rows != 0 {
			if err := t.Resize(in.rows, in.cols); err != nil {
				p.end(websocket.StatusGoingAway)
				return
			}
			continue
		}
		for b := in.b; len(b) > 0; {
			n, err := t.Write(b)
			if err != nil || n <= 0 || n > len(b) {
				p.end(websocket.StatusGoingAway)
				return
			}
			b = b[n:]
		}
		p.queued.Add(-int64(len(in.b)))
	}
}

// send copies PTY output to the hub until the PTY ends, then ends the stream.
func (p *pipe) send(t Terminal) {
	b := make([]byte, outputRead)
	for {
		n, err := t.Read(b)
		if n > 0 {
			if !p.room(n) {
				return
			}
			p.sent.Add(int64(n))
			ctx, cancel := context.WithTimeout(p.ctx, writeTimeout)
			werr := p.c.Write(ctx, websocket.MessageBinary, b[:n])
			cancel()
			if werr != nil {
				p.end(websocket.StatusGoingAway)
				return
			}
		}
		if err != nil {
			p.end(websocket.StatusNormalClosure)
			return
		}
	}
}

// end closes the PTY and the stream once, whichever side ends first.
func (p *pipe) end(code websocket.StatusCode) {
	p.once.Do(func() {
		p.mu.Lock()
		p.ended = true
		t := p.terminal
		p.mu.Unlock()
		close(p.done)
		// Both run at once: a PTY drains within its own bound, and the hub
		// gets its close frame without waiting for it. run waits for both.
		p.closing.Add(2)
		go func() {
			defer p.closing.Done()
			if t != nil {
				t.Close()
			}
		}()
		go func() {
			defer p.closing.Done()
			// A ping must never cut the close handshake short.
			p.stopBeat()
			p.beating.Wait()
			closeWithin(p.c, p.raw, code, p.cancel)
		}()
	})
}

// closeWithin sends the close frame and gives the peer closeWindow to answer.
// Then it cancels the pending Read and closes the transport itself: the
// library's close handshake reads with no time limit, and cancelling a Read
// that is not running closes nothing. With the transport gone the Close
// returns at once; waiting for it is bounded too, so no goroutine is left.
func closeWithin(c *websocket.Conn, raw *rawConns, code websocket.StatusCode, cancelRead context.CancelFunc) {
	done := make(chan struct{})
	go func() { c.Close(code, ""); close(done) }()
	timer := time.NewTimer(closeWindow)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
	cancelRead()
	raw.Close()
	timer.Reset(closeWindow)
	select {
	case <-done:
	case <-timer.C:
	}
}

// heartbeat pings the hub once it has sent nothing (no frame, no pong) for a
// whole PingInterval, until the stream ends. The pong is read by input, which
// reads for as long as the stream lasts. A pong later than PingTimeout ends
// the stream as a disconnect; while output the hub has not acked is ahead of
// the ping, the pong may take PingAllowance (liveness.Progress.PingQueued),
// since the hub reads that output first. Without it a hub that vanished
// silently held the stream, its slot and its tmux attach for good: the
// window stops output long before the write timeout could notice.
func (p *pipe) heartbeat() {
	c := p.a.config
	queued := func() bool { return p.sent.Load() > p.acked.Load() }
	ping := func(ctx context.Context) error {
		if hook := streamPingHook.Load(); hook != nil {
			(*hook)()
		}
		return p.c.Ping(ctx)
	}
	for {
		if !p.progress.Quiet(p.beat.Done(), c.PingInterval) {
			return
		}
		if err := p.progress.PingQueued(p.beat, ping, c.PingTimeout, c.PingAllowance, queued); err != nil {
			// beat ends only inside end, which runs once: ending again then
			// changes nothing.
			p.end(websocket.StatusGoingAway)
			return
		}
	}
}

// streamPingHook, a test seam, runs before each stream heartbeat ping;
// streamBeatExit, another, as the heartbeat returns.
var streamPingHook, streamBeatExit atomic.Pointer[func()]
