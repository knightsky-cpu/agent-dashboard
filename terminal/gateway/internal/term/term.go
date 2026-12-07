// Package term runs a command in its own session on a controlling PTY.
package term

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"sync"
	"syscall"
	"time"

	"agentdashboard/terminal/gateway/internal/pty"
)

const readSize = 32 * 1024

type Options struct {
	Rows, Cols   uint16
	Env          []string
	CloseTimeout time.Duration
}

type Process struct {
	pair       *pty.Pair
	cmd        *exec.Cmd
	output     chan []byte
	closing    chan struct{}
	readDone   chan struct{}
	childDone  chan struct{}
	closeDone  chan struct{}
	closeOnce  sync.Once
	readMu     sync.Mutex
	pending    []byte
	readErr    error
	waitErr    error
	closeErr   error
	closeLimit time.Duration
	enumerate  func(int) ([]sessionProcess, error)
	sendSignal func(int, syscall.Signal) error
	foreground func() (int, error)
	source     io.Reader
}

var childSignals sync.Once
var childSignalsErr error

func defaultChildSignals() error {
	childSignals.Do(func() {
		// The runtime's sigInstallGoHandler preserves inherited SIG_IGN for
		// HUP and INT. Keeping Notify active makes exec reset them to default,
		// while this gateway continues to discard originally ignored signals.
		for _, sig := range []os.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM} {
			if signal.Ignored(sig) {
				signal.Notify(make(chan os.Signal, 1), sig)
			}
		}
		// The runtime does not record inherited SIG_IGN for these default
		// job-control signals. Query their dispositions directly, so an
		// originally default gateway disposition is left alone.
		// The gateway runs as a service with no controlling tty, never as a
		// background terminal job: catching inherited-ignored TTIN/TTOU can
		// otherwise restart background tty reads/writes forever under tostop.
		for _, sig := range []syscall.Signal{syscall.SIGTSTP, syscall.SIGTTIN, syscall.SIGTTOU} {
			ignored, err := jobControlIgnored(sig)
			if err != nil {
				childSignalsErr = err
				return
			}
			if ignored {
				signal.Notify(make(chan os.Signal, 1), sig)
			}
		}
	})
	return childSignalsErr
}

func Start(ctx context.Context, args []string, options Options) (*Process, error) {
	return start(ctx, args, options, sessionProcesses)
}

func start(ctx context.Context, args []string, options Options, enumerate func(int) ([]sessionProcess, error)) (*Process, error) {
	if len(args) == 0 || args[0] == "" {
		return nil, errors.New("a terminal command is required")
	}
	if options.Rows == 0 || options.Cols == 0 || (options.CloseTimeout != 0 && options.CloseTimeout < 50*time.Millisecond) {
		return nil, errors.New("invalid terminal options")
	}
	if options.CloseTimeout == 0 {
		options.CloseTimeout = 2 * time.Second
	}
	if err := defaultChildSignals(); err != nil {
		return nil, err
	}
	pair, err := pty.Open()
	if err != nil {
		return nil, err
	}
	if err := pair.Resize(options.Rows, options.Cols); err != nil {
		pair.Close()
		return nil, err
	}
	process := &Process{
		pair: pair, output: make(chan []byte, 2), closing: make(chan struct{}),
		readDone: make(chan struct{}), childDone: make(chan struct{}),
		closeDone: make(chan struct{}), closeLimit: options.CloseTimeout,
		enumerate: enumerate, sendSignal: syscall.Kill, foreground: pair.ForegroundGroup, source: pair.Master,
	}
	command := exec.CommandContext(ctx, args[0], args[1:]...)
	command.Stdin, command.Stdout, command.Stderr = pair.Slave, pair.Slave, pair.Slave
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	baseEnv := options.Env
	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	command.Env = append(append([]string(nil), baseEnv...), "TERM=xterm-256color", "COLORTERM=truecolor")
	// CommandContext must terminate the terminal job, rather than just the shell.
	command.Cancel = func() error {
		go process.Close()
		return os.ErrProcessDone
	}
	process.cmd = command
	if err := command.Start(); err != nil {
		pair.Close()
		return nil, err
	}
	pair.Slave.Close()
	go func() {
		process.waitErr = command.Wait()
		close(process.childDone)
	}()
	go process.pump()
	return process, nil
}

func (p *Process) PID() int { return p.cmd.Process.Pid }

// Wait waits for the child to be reaped, independently of terminal output.
// It returns the child's exit status from exec.Cmd.Wait, including non-zero or
// signaled exits after Close. Such exits do not mean cleanup failed: Close
// reports cleanup errors separately. Repeated calls retain the child result.
// If ctx ends before the child is reaped, Wait returns ctx.Err().
func (p *Process) Wait(ctx context.Context) error {
	select {
	case <-p.childDone:
		return p.waitErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *Process) pump() {
	defer close(p.readDone)
	defer close(p.output)
	for {
		buffer := make([]byte, readSize)
		n, err := p.source.Read(buffer)
		if n != 0 {
			select {
			case <-p.closing:
				// A disconnected consumer must not prevent draining to EOF.
			case p.output <- buffer[:n]:
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, syscall.EIO) {
				p.readErr = io.EOF
			} else {
				p.readErr = err
			}
			return
		}
		// Darwin can return tiny PTY reads under a flood. Yield to let them
		// coalesce. Linux must read without this pause (decision rule 12).
		if runtime.GOOS == "darwin" {
			time.Sleep(100 * time.Microsecond)
		}
	}
}

// Read preserves a forced-close error (os.ErrClosed) when the close deadline
// interrupts the master; a drained or hung-up terminal ends with io.EOF.
func (p *Process) Read(buffer []byte) (int, error) {
	if len(buffer) == 0 {
		return 0, nil
	}
	p.readMu.Lock()
	defer p.readMu.Unlock()
	if len(p.pending) == 0 {
		data, ok := <-p.output
		if !ok {
			return 0, p.readErr
		}
		p.pending = data
	}
	n := copy(buffer, p.pending)
	p.pending = p.pending[n:]
	return n, nil
}

func (p *Process) Write(buffer []byte) (int, error) {
	select {
	case <-p.closing:
		return 0, os.ErrClosed
	default:
		return p.pair.Master.Write(buffer)
	}
}

func (p *Process) Resize(rows, cols uint16) error { return p.pair.Resize(rows, cols) }

// Each round takes a fresh session snapshot; cached group IDs must never be
// used after their last member has left the session (PID/group reuse).
func (p *Process) signalJob(signal syscall.Signal, groups map[int]bool, deadline time.Time) {
	clear(groups)
	if !deadline.IsZero() && !time.Now().Before(deadline) {
		return
	}
	members, err := p.enumerate(p.PID())
	if err != nil {
		// If enumeration is unavailable, retain the previous foreground/shell
		// signalling strategy, with escalation. Never cache groups across rounds.
		if group, e := p.foreground(); e == nil && group > 1 {
			groups[group] = true
		}
		select {
		case <-p.childDone:
		default:
			groups[p.PID()] = true
		}
	} else {
		for _, member := range members {
			if member.group > 1 {
				groups[member.group] = true
			}
		}
	}
	for group := range groups {
		if !deadline.IsZero() && !time.Now().Before(deadline) {
			return
		}
		// One fresh membership snapshot per round avoids quadratic table
		// scans. No group ID is retained for use in a later round.
		_ = p.sendSignal(-group, signal)
	}
}

func (p *Process) sessionAlive() bool {
	members, err := p.enumerate(p.PID())
	// On enumeration failure the child/reader channels and foreground fallback
	// still drive the bounded shutdown; refusal is not treated as evidence of
	// a successfully enumerated empty session.
	return err == nil && len(members) > 0
}

// Close releases back-pressure and signals every group in the terminal session,
// drains through EOF, and reaps independently. A stuck slave has a hard limit.
func (p *Process) Close() error {
	p.closeOnce.Do(func() {
		defer close(p.closeDone)
		limit := time.Now().Add(p.closeLimit)
		deadline := time.NewTimer(time.Until(limit))
		defer deadline.Stop()
		groups := make(map[int]bool)
		finishDeadline := func() {
			// The final kill is mandatory even if an OS enumeration or signal
			// syscall consumed the remaining budget. It uses one fresh snapshot.
			p.signalJob(syscall.SIGKILL, groups, time.Time{})
			p.closeErr = context.DeadlineExceeded
			p.pair.Master.Close()
		}
		close(p.closing)
		child, reader := p.childDone, p.readDone
		select {
		case <-child:
			child = nil
		default:
		}
		select {
		case <-reader:
			reader = nil
		default:
		}
		if child == nil && reader == nil && !p.sessionAlive() {
			if !time.Now().Before(limit) {
				finishDeadline()
				return
			}
			p.closeErr = p.pair.Master.Close()
			return
		}
		p.signalJob(syscall.SIGHUP, groups, limit)
		// Keep the hard deadline at entry, but give HUP a drain grace from
		// the budget left after its round, even when that round was slow.
		remaining := time.Until(limit)
		terminate := time.NewTimer(remaining / 4)
		kill := time.NewTimer(remaining / 2)
		defer terminate.Stop()
		defer kill.Stop()
		// Both timers can be ready after a scheduling delay. Enable the KILL
		// round only after TERM; an exhausted budget uses finishDeadline.
		var killRound <-chan time.Time
		poll := time.NewTicker(5 * time.Millisecond)
		defer poll.Stop()
		for child != nil || reader != nil || (time.Now().Before(limit) && p.sessionAlive()) {
			if !time.Now().Before(limit) {
				finishDeadline()
				return
			}
			select {
			case <-child:
				child = nil
			case <-reader:
				reader = nil
			case <-terminate.C:
				p.signalJob(syscall.SIGTERM, groups, limit)
				killRound = kill.C
			case <-killRound:
				p.signalJob(syscall.SIGKILL, groups, limit)
			case <-poll.C:
			case <-deadline.C:
				finishDeadline()
				return
			}
		}
		if !time.Now().Before(limit) {
			finishDeadline()
			return
		}
		p.closeErr = p.pair.Master.Close()
	})
	<-p.closeDone
	return p.closeErr
}
