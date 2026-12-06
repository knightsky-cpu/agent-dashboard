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
	p.sendSignal = func(int, syscall.Signal) error { return nil }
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
	p.signalJob(syscall.SIGTERM, groups)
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
	p.signalJob(syscall.SIGTERM, map[int]bool{})
	if len(sent) != 2 {
		t.Fatalf("fallback groups: %v", sent)
	}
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
	p, err := Start(context.Background(), []string{"/bin/sh", "-c", "exit"}, Options{Rows: 24, Cols: 80, CloseTimeout: time.Nanosecond})
	if err == nil {
		defer cleanupProcess(t, p)
		t.Fatal("accepted unworkable close limit")
	}
}
