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
	pair           *pty.Pair
	cmd            *exec.Cmd
	output         chan []byte
	closing        chan struct{}
	readDone       chan struct{}
	childDone      chan struct{}
	closeDone      chan struct{}
	closeOnce      sync.Once
	readMu         sync.Mutex
	pending        []byte
	readErr        error
	waitErr        error
	closeErr       error
	closeLimit     time.Duration
	enumerate      func(int) ([]sessionProcess, error)
	sendSignal     func(int, syscall.Signal) error
	ownGroupSignal func(syscall.Signal) error
	foreground     func() (int, error)
	source         io.Reader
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
	process.ownGroupSignal = func(sig syscall.Signal) error { return signalOwnGroup(process.PID(), sig) }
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
	p.snapshotGroups(groups, members, err)
	p.signalGroups(signal, groups, deadline)
}

func (p *Process) snapshotGroups(groups map[int]bool, members []sessionProcess, err error) {
	clear(groups)
	if err != nil {
		// If enumeration is unavailable, retain foreground/shell signalling with
		// escalation. Refusal is never evidence of a successfully empty session.
		if group, e := p.foreground(); e == nil && group > 1 {
			groups[group] = true
		}
		select {
		case <-p.childDone:
		default:
			groups[p.PID()] = true
		}
		return
	}
	for _, member := range members {
		if member.group > 1 {
			groups[member.group] = true
		}
	}
}

func (p *Process) signalGroups(signal syscall.Signal, groups map[int]bool, deadline time.Time) {
	for group := range groups {
		if !deadline.IsZero() && !time.Now().Before(deadline) {
			return
		}
		// Groups come only from this pass's snapshot, never a recorded group.
		_ = p.sendSignal(-group, signal)
	}
}

// Close releases back-pressure and signals every group in the terminal session,
// drains through EOF, and reaps independently. Cleanup is best-effort against
// evasive process trees without kernel containment; scans and kills repeat
// until completion or the deadline. OS calls can consume the remaining budget.
func (p *Process) Close() error {
	p.closeOnce.Do(func() {
		defer close(p.closeDone)
		entry := time.Now()
		limit := entry.Add(p.closeLimit)
		groups := make(map[int]bool)
		// These timestamps authorize grace only, never a target: other groups
		// must still occur in the current successful membership snapshot.
		termed := make(map[int]time.Time)
		var emptySince, termAt, killAt time.Time
		const (
			hupPhase = iota
			termPhase
			killPhase
			deadlinePhase
		)
		phase := hupPhase
		killReadyGroups := func(groups map[int]bool, deadline time.Time) {
			// A final sweep is another fresh snapshot, not permission to advance
			// the phase. Preserve both the global schedule and late-group grace.
			if phase == hupPhase || time.Now().Before(termAt) {
				return
			}
			for group := range groups {
				if !deadline.IsZero() && !time.Now().Before(deadline) {
					return
				}
				if at, ok := termed[group]; !ok {
					_ = p.sendSignal(-group, syscall.SIGTERM)
					termed[group] = time.Now()
				} else if (phase == deadlinePhase || (phase == killPhase && !time.Now().Before(killAt))) && time.Since(at) >= p.closeLimit/16 {
					_ = p.sendSignal(-group, syscall.SIGKILL)
				}
			}
		}
		ownGone := false
		// ownKilled is set only once the own-group SIGKILL has returned nil.
		// Only after it may a zombie-only probe count as absence.
		ownKilled := false
		snapshot := func(members []sessionProcess, err error) {
			p.snapshotGroups(groups, members, err)
			if ownGone {
				delete(groups, p.PID())
			} else if err != nil {
				select {
				case <-p.childDone:
					// A remembered foreground ID is not fresh membership evidence.
					// The independently probed own path handles hidden members.
					delete(groups, p.PID())
				default:
				}
			}
		}
		// A successful post-reap probe authorizes only the immediately following
		// signal. The group cannot be reused while members exist; reuse between
		// this probe and signal requires a full PID wraparound in that gap, the
		// same accepted snapshot-then-signal race as snapshotGroups.
		//
		// Probing on every pass keeps that window one pass wide. A group id held
		// by a zombie cannot be reused, so a zombie-only result (treated as
		// present until our own KILL) keeps the id ours across passes; the
		// residual case is the same accepted full-wraparound class.
		// A kernel ESRCH is authoritative at any time. A zombie-only scan
		// (errOwnGroupZombieOnly) is not: the /proc scan can miss a live member
		// forked after its listing. It counts as present, so the scheduled TERM
		// and KILL go out, and latches absence only after our own SIGKILL has
		// been delivered, which reaches every member including one forked during
		// the kill (best-effort limits: a member this user may not signal).
		probeOwn := func(deadline time.Time) bool {
			if !deadline.IsZero() && !time.Now().Before(deadline) {
				return false
			}
			err := p.ownGroupSignal(0)
			present := err == nil
			switch {
			case errors.Is(err, syscall.ESRCH):
				ownGone = true
			case errors.Is(err, errOwnGroupZombieOnly):
				if ownKilled {
					ownGone = true
				} else {
					present = true
				}
			}
			return present && (deadline.IsZero() || time.Now().Before(deadline))
		}
		finishDeadline := func() {
			// The final kill is mandatory even if an OS enumeration or signal syscall
			// consumed the budget. Only this branch takes an unbudgeted fresh snapshot,
			// and its probe may run one extra unbudgeted /proc scan (bounded, no loop).
			members, err := p.enumerate(p.PID())
			snapshot(members, err)
			p.signalGroups(syscall.SIGKILL, groups, time.Time{})
			if !ownGone && probeOwn(time.Time{}) {
				_ = p.ownGroupSignal(syscall.SIGKILL)
			}
			p.closeErr = context.DeadlineExceeded
			p.pair.Master.Close()
		}
		close(p.closing)
		child, reader := p.childDone, p.readDone
		emptyScans := 0
		for {
			// Safety checks bracket potentially slow OS calls. The scheduling clock
			// below is sampled once per pass, after the one membership scan, so a scan
			// cannot make the due-step decision stale or start another scan after expiry.
			if !time.Now().Before(limit) {
				finishDeadline()
				return
			}
			members, err := p.enumerate(p.PID())
			now := time.Now()
			if !now.Before(limit) {
				finishDeadline()
				return
			}
			snapshot(members, err)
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
			// After reap and EOF, independently probe for scan-hidden members.
			// Gone is latched even before TERM, allowing clean early completion.
			if child == nil && reader == nil && !ownGone && probeOwn(limit) {
				if phase != hupPhase && !now.Before(termAt) {
					if at, ok := termed[p.PID()]; !ok {
						_ = p.ownGroupSignal(syscall.SIGTERM)
						termed[p.PID()] = time.Now()
					} else if (phase == deadlinePhase || (phase == killPhase && !now.Before(killAt))) && time.Since(at) >= p.closeLimit/16 {
						if p.ownGroupSignal(syscall.SIGKILL) == nil {
							ownKilled = true
						}
						if time.Now().Before(limit) {
							probeOwn(limit)
						}
					}
				}
			}
			if ownGone {
				delete(groups, p.PID())
			}
			if !time.Now().Before(limit) {
				finishDeadline()
				return
			}
			if child == nil && reader == nil && err == nil && len(members) == 0 {
				emptyScans++
				if emptySince.IsZero() {
					emptySince = now
				}
				if emptyScans >= 3 && now.Sub(emptySince) >= 20*time.Millisecond {
					// Non-atomic scans can miss a fork. End every successful close with
					// a final fresh snapshot, escalating each member with TERM grace.
					members, err = p.enumerate(p.PID())
					if !time.Now().Before(limit) {
						finishDeadline()
						return
					}
					// A failed final scan never authorizes foreground/PID fallback.
					if err == nil {
						snapshot(members, nil)
						killReadyGroups(groups, limit)
					}
					if !time.Now().Before(limit) {
						finishDeadline()
						return
					}
					if err == nil && len(members) == 0 && ownGone {
						p.closeErr = p.pair.Master.Close()
						return
					}
					// A final scan that finds a member or fails invalidates the
					// confirmation. Keep escalating, then confirm emptiness again.
					emptySince = time.Time{}
					emptyScans = 0
					continue
				}
			} else {
				emptySince = time.Time{}
				emptyScans = 0
			}
			// One due step per pass, deadline first, then KILL, then TERM. A phase is
			// enabled only by completion of its predecessor, independent of timer or
			// select fairness. signalGroups checks the deadline within large rounds.
			switch {
			case !time.Now().Before(limit):
				finishDeadline()
				return
			case phase == deadlinePhase || (phase == killPhase && !now.Before(killAt)):
				killReadyGroups(groups, limit)
				phase = deadlinePhase
			case phase == termPhase && !now.Before(termAt):
				for group := range groups {
					if !time.Now().Before(limit) {
						break
					}
					if _, ok := termed[group]; !ok {
						_ = p.sendSignal(-group, syscall.SIGTERM)
						termed[group] = time.Now()
					}
				}
				killAt = afterRound(entry.Add(p.closeLimit/2), time.Now(), limit, p.closeLimit/16)
				phase = killPhase
			case phase == hupPhase:
				p.signalGroups(syscall.SIGHUP, groups, limit)
				termAt = afterRound(entry.Add(p.closeLimit/4), time.Now(), limit, p.closeLimit/16)
				phase = termPhase
			}
			next := limit
			if phase == termPhase {
				next = termAt
			}
			if phase == killPhase {
				next = killAt
			}
			wait := min(time.Until(next), 5*time.Millisecond)
			// A single wait timer; ready child/reader channels are disabled above.
			timer := time.NewTimer(wait)
			select {
			case <-child:
				child = nil
			case <-reader:
				reader = nil
			case <-timer.C:
			}
			timer.Stop()
		}
	})
	<-p.closeDone
	return p.closeErr
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// Preserve the entry-based due time and each completed round's grace. The
// deadline takes precedence when the remaining budget cannot fit that grace.
func afterRound(anchor, end, limit time.Time, grace time.Duration) time.Time {
	return minTime(maxTime(anchor, end.Add(grace)), limit.Add(-time.Nanosecond))
}
