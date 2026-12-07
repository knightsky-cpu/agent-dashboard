package term

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/pty"
)

// Synthetic IDs are never sent to the operating system: sendSignal is fake.
func fakeProcess(t *testing.T) *Process {
	t.Helper()
	pair, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pair.Close() })
	p := &Process{pair: pair, cmd: &exec.Cmd{Process: &os.Process{Pid: 101}}, output: make(chan []byte, 2), closing: make(chan struct{}), childDone: make(chan struct{}), readDone: make(chan struct{}), closeDone: make(chan struct{}), closeLimit: 100 * time.Millisecond, source: pair.Master}
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, nil }
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == 0 {
			return syscall.ESRCH
		}
		return nil
	}
	p.foreground = func() (int, error) { return 101, nil }
	return p
}

func TestCloseTracksSessionAfterReapAndReenumerates(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	close(p.readDone)
	members := []sessionProcess{{102, 102}, {103, 101}}
	var sent []syscall.Signal
	p.enumerate = func(sid int) ([]sessionProcess, error) {
		if sid != 101 {
			t.Error("wrong session")
		}
		return append([]sessionProcess(nil), members...), nil
	}
	p.sendSignal = func(group int, sig syscall.Signal) error {
		if sig == 0 {
			return syscall.ESRCH
		}
		if group != -102 && group != -101 {
			t.Error("wrong group")
		}
		sent = append(sent, sig)
		if sig == syscall.SIGTERM {
			for i, m := range members {
				if -m.group == group {
					members = append(members[:i], members[i+1:]...)
					break
				}
			}
		}
		return nil
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if len(sent) < 4 || sent[0] != syscall.SIGHUP || sent[len(sent)-1] != syscall.SIGTERM {
		t.Fatalf("session members escaped escalation: %v", sent)
	}
}

func TestSignalNeverUsesAStaleGroup(t *testing.T) {
	p := fakeProcess(t)
	p.enumerate = func(int) ([]sessionProcess, error) { return []sessionProcess{{102, 102}}, nil }
	var sent []int
	p.sendSignal = func(g int, _ syscall.Signal) error { sent = append(sent, g); return nil }
	groups := map[int]bool{777: true}
	p.signalJob(syscall.SIGTERM, groups, time.Time{})
	if len(sent) != 1 || sent[0] != -102 {
		t.Fatalf("signalled groups without session membership: %v", sent)
	}
}

func TestEnumerationFailureUsesForegroundFallback(t *testing.T) {
	p := fakeProcess(t)
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, errors.New("unavailable") }
	p.foreground = func() (int, error) { return 102, nil }
	var sent []int
	p.sendSignal = func(g int, _ syscall.Signal) error { sent = append(sent, g); return nil }
	// A prior successful round cached a group that has since left the session.
	p.signalJob(syscall.SIGTERM, map[int]bool{777: true}, time.Time{})
	if len(sent) != 2 || (sent[0] != -101 && sent[0] != -102) || (sent[1] != -101 && sent[1] != -102) {
		t.Fatalf("fallback groups: %v", sent)
	}
}

// The scheduled KILL round sees no members. A new group appears only after that
// round; the deadline's own kill must reach it before closing the master.
func TestDeadlineKillsGroupAppearingAfterKillRound(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 400 * time.Millisecond
	started := time.Now()
	maskedKillRound := false
	p.enumerate = func(int) ([]sessionProcess, error) {
		elapsed := time.Since(started)
		if elapsed >= 180*time.Millisecond && elapsed < 350*time.Millisecond {
			maskedKillRound = true
			return nil, nil
		}
		return []sessionProcess{{102, 102}}, nil
	}
	kills := 0
	p.sendSignal = func(group int, sig syscall.Signal) error {
		if sig == syscall.SIGKILL {
			kills++
			if !maskedKillRound || group != -102 {
				t.Error("SIGKILL came from the early timer or wrong group")
			}
			if err := p.pair.Resize(24, 80); err != nil {
				t.Errorf("master closed before deadline kill: %v", err)
			}
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("deadline result: %v", err)
	}
	if !maskedKillRound || kills != 1 {
		t.Fatalf("deadline did not kill newly appeared group: masked=%v kills=%d", maskedKillRound, kills)
	}
}

func TestCloseManyGroupsEnumeratesOncePerPass(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 150 * time.Millisecond
	members := make([]sessionProcess, 300)
	for i := range members {
		members[i] = sessionProcess{pid: 1000 + i, group: 1000 + i}
	}
	calls, kills := 0, 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		calls++
		time.Sleep(time.Millisecond)
		return members, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == 0 {
			return syscall.ESRCH
		}
		if sig == syscall.SIGKILL {
			kills++
			if kills == 300 {
				members = nil
				close(p.childDone)
				close(p.readDone)
			}
		}
		return nil
	}
	started := time.Now()
	err := p.Close()
	// The ordered loop polls once per pass, never once per group; 40 scans
	// permits its 5ms polling and empty confirmation, but not 300 scans/round.
	if calls > 40 || time.Since(started) > 200*time.Millisecond || err != nil || kills != 300 {
		t.Fatalf("unbounded group scans: calls=%d elapsed=%v kills=%d err=%v", calls, time.Since(started), kills, err)
	}
}

func TestCloseCountsInitialRoundAgainstDeadline(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	first := true
	p.enumerate = func(int) ([]sessionProcess, error) {
		if first {
			first = false
			time.Sleep(70 * time.Millisecond)
		}
		return []sessionProcess{{102, 102}}, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == syscall.SIGKILL {
			close(p.childDone)
			close(p.readDone)
			p.enumerate = func(int) ([]sessionProcess, error) { return nil, nil }
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("overrun returned success: %v", err)
	}
}

func TestSignalRoundBudget(t *testing.T) {
	p := fakeProcess(t)
	members := make([]sessionProcess, 300)
	for i := range members {
		members[i] = sessionProcess{1000 + i, 1000 + i}
	}
	calls, sent := 0, 0
	p.enumerate = func(int) ([]sessionProcess, error) { calls++; return members, nil }
	p.sendSignal = func(int, syscall.Signal) error { sent++; time.Sleep(time.Millisecond); return nil }
	started := time.Now()
	p.signalJob(syscall.SIGHUP, make(map[int]bool), started.Add(10*time.Millisecond))
	if calls != 1 || sent == 0 || sent >= 300 || time.Since(started) > 100*time.Millisecond {
		t.Fatalf("round ignored budget: scans=%d signals=%d elapsed=%v", calls, sent, time.Since(started))
	}
}

func TestSignalRoundRejectsExpiredBudget(t *testing.T) {
	p := fakeProcess(t)
	p.enumerate = func(int) ([]sessionProcess, error) { t.Error("enumerated after budget ended"); return nil, nil }
	p.sendSignal = func(int, syscall.Signal) error { t.Error("signalled after budget ended"); return nil }
	p.signalJob(syscall.SIGHUP, make(map[int]bool), time.Now().Add(-time.Second))
}

type delayedTail struct {
	release chan struct{}
	once    sync.Once
	tail    bool
}

func (r *delayedTail) Read(b []byte) (int, error) {
	if r.tail {
		return 0, io.EOF
	}
	<-r.release
	r.tail = true
	return copy(b, "late"), nil
}

func TestCloseWaitsForEOFAfterChildExit(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	source := &delayedTail{release: make(chan struct{})}
	p.source = source
	t.Cleanup(func() { source.once.Do(func() { close(source.release) }) })
	go p.pump()
	done := make(chan error, 1)
	go func() { done <- p.Close() }()
	select {
	case err := <-done:
		t.Fatalf("close skipped post-reap EOF: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	source.once.Do(func() { close(source.release) })
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !source.tail {
		t.Fatal("post-exit tail not read")
	}
	if _, err := p.pair.Master.Read(make([]byte, 1)); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("master open: %v", err)
	}
}

func TestDeadlineKillsAndInterruptsPendingRead(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	p.enumerate = func(int) ([]sessionProcess, error) { return []sessionProcess{{102, 102}}, nil }
	var last syscall.Signal
	p.sendSignal = func(_ int, sig syscall.Signal) error { last = sig; return nil }
	go p.pump()
	read := make(chan error, 1)
	go func() { _, err := p.Read(make([]byte, 1)); read <- err }()
	start := time.Now()
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("deadline: %v", err)
	}
	if time.Since(start) > 500*time.Millisecond {
		t.Fatal("close exceeded bound")
	}
	if last != syscall.SIGKILL {
		t.Fatalf("deadline skipped kill: %v", last)
	}
	select {
	case err := <-read:
		if !errors.Is(err, os.ErrClosed) {
			t.Fatalf("forced read: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("pending read stuck")
	}
}

func TestRejectTinyCloseLimits(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	p, err := Start(ctx, []string{"/bin/sh", "-c", "exit"}, Options{Rows: 24, Cols: 80, CloseTimeout: time.Nanosecond})
	if err == nil {
		guardProcess(t, p)
		t.Fatal("accepted unworkable close limit")
	}
}
