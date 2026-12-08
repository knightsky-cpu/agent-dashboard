package agent

import (
	"context"
	"errors"
	"io"
	"sync"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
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
)

var errStreams = errors.New("the agent has as many streams open as it allows")

// attach opens one stream to the hub for an existing shell: dial, prove the
// stream id with the agent key, then pipe in the background until either side
// ends it. conn bounds the handshake; run bounds the stream's life. A stream
// holds one of maxStreams slots from before its dial until it ends.
func (a *Agent) attach(conn, run context.Context, name, stream string) (err error) {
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
	argv, err := a.config.Shells.Attach(name)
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
	p := &pipe{a: a, c: c, raw: raw, argv: argv, ctx: ctx, cancel: cancel}
	a.streams.Add(1)
	go func() {
		defer a.streams.Done()
		defer release()
		p.run(run)
	}()
	return nil
}

// pipe is one attached stream. Its PTY starts on the first resize, like the
// gateway's lazyTerminal, so an abandoned stream never runs a command.
type pipe struct {
	a      *Agent
	c      *websocket.Conn
	raw    *rawConns
	argv   []string
	ctx    context.Context // the read context: cancelling it drops the transport
	cancel context.CancelFunc

	mu       sync.Mutex
	terminal Terminal
	ended    bool
	output   sync.WaitGroup
	closing  sync.WaitGroup
	once     sync.Once
}

func (p *pipe) run(run context.Context) {
	defer p.cancel()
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
	p.output.Wait()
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
		if kind == websocket.MessageText {
			f, err := agentproto.Decode(b)
			if err != nil || !same(f, agentproto.Frame{Type: "resize", Rows: f.Rows, Cols: f.Cols}) ||
				f.Rows == 0 || f.Cols == 0 || f.Rows > maxSize || f.Cols > maxSize {
				return websocket.StatusPolicyViolation
			}
			if err := p.resize(f.Rows, f.Cols); err != nil {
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
		for len(b) > 0 {
			n, err := t.Write(b)
			if err != nil || n <= 0 || n > len(b) {
				return websocket.StatusGoingAway
			}
			b = b[n:]
		}
	}
}

// resize starts the PTY on the first call and resizes it afterwards.
func (p *pipe) resize(rows, cols uint16) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended {
		return io.ErrClosedPipe
	}
	if p.terminal != nil {
		return p.terminal.Resize(rows, cols)
	}
	t, err := p.a.config.Start(p.ctx, p.argv, term.Options{Rows: rows, Cols: cols})
	if err != nil {
		return err
	}
	p.terminal = t
	p.output.Add(1)
	go func() {
		defer p.output.Done()
		p.send(t)
	}()
	return nil
}

// send copies PTY output to the hub until the PTY ends, then ends the stream.
func (p *pipe) send(t Terminal) {
	b := make([]byte, outputRead)
	for {
		n, err := t.Read(b)
		if n > 0 {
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
