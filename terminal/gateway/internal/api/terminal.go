package api

import (
	"context"
	"errors"
	"io"
	"sync"

	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/wsterm"
)

var (
	errSessionEnded = errors.New("terminal session ended")
	errShellGone    = errors.New("the shell is no longer the one the ticket was for")
)

// The bridge accepts the socket before opening a PTY. Its first resize supplies
// the initial size; malformed or abandoned upgrades never start a command.
type lazyTerminal struct {
	mu    sync.Mutex
	ctx   context.Context
	argv  []string
	start func(context.Context, []string, term.Options) (wsterm.Terminal, error)
	ready chan struct{}
	// touch records client input on the session and reports whether the
	// session is still live; input is refused once it is not (R133-1).
	touch func() bool
	// check, when set, runs just before the PTY starts; false refuses it
	// (FT2c: the shell is no longer the one the ticket was bound to).
	check    func() bool
	terminal wsterm.Terminal
	closed   bool
	once     sync.Once
	closeErr error
}

func newLazy(ctx context.Context, argv []string, start func(context.Context, []string, term.Options) (wsterm.Terminal, error)) *lazyTerminal {
	return &lazyTerminal{ctx: ctx, argv: append([]string(nil), argv...), start: start, ready: make(chan struct{})}
}
func (l *lazyTerminal) Resize(rows, cols uint16) error {
	if !l.input() {
		return errSessionEnded
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return io.ErrClosedPipe
	}
	if l.terminal != nil {
		return l.terminal.Resize(rows, cols)
	}
	if l.check != nil && !l.check() {
		return errShellGone
	}
	p, err := l.start(l.ctx, l.argv, term.Options{Rows: rows, Cols: cols})
	if err != nil {
		return err
	}
	l.terminal = p
	close(l.ready)
	return nil
}
func (l *lazyTerminal) Read(b []byte) (int, error) {
	select {
	case <-l.ready:
	case <-l.ctx.Done():
		return 0, l.ctx.Err()
	}
	l.mu.Lock()
	p := l.terminal
	closed := l.closed
	l.mu.Unlock()
	if closed || p == nil {
		return 0, io.EOF
	}
	return p.Read(b)
}
func (l *lazyTerminal) input() bool {
	return l.touch == nil || l.touch()
}
func (l *lazyTerminal) Write(b []byte) (int, error) {
	if !l.input() {
		return 0, errSessionEnded
	}
	l.mu.Lock()
	p := l.terminal
	closed := l.closed
	l.mu.Unlock()
	if closed || p == nil {
		return 0, errors.New("terminal requires first resize")
	}
	return p.Write(b)
}
func (l *lazyTerminal) Close() error {
	l.once.Do(func() {
		l.mu.Lock()
		l.closed = true
		p := l.terminal
		if p == nil {
			close(l.ready)
		}
		l.mu.Unlock()
		if p != nil {
			l.closeErr = p.Close()
		}
	})
	return l.closeErr
}
