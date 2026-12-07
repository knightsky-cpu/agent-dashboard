package term

import (
	"context"
	"errors"
	"io"
	"syscall"
	"testing"
	"time"
)

// Register this immediately after a successful start, before any blocking
// operation. Even a body stuck in Close cannot prevent the emergency kill.
func guardProcess(t *testing.T, p *Process) {
	t.Helper()
	// Outlast the fixture's normal subprocess deadline and drain window, but
	// still fire before the test runner can panic without running cleanups.
	limit := 90 * time.Second
	if deadline, ok := t.Deadline(); ok && time.Until(deadline)-time.Second < limit {
		limit = time.Until(deadline) - time.Second
	}
	watchdog := time.AfterFunc(limit, func() { killOwnedProcess(p) })
	t.Cleanup(func() {
		defer watchdog.Stop()
		cleanupProcess(t, p)
	})
}

func killOwnedProcess(p *Process) {
	// Only the exact session group and shell PID started by this test.
	_ = syscall.Kill(-p.PID(), syscall.SIGKILL)
	select {
	case <-p.childDone:
	default:
		_ = syscall.Kill(p.PID(), syscall.SIGKILL)
	}
	_ = p.pair.Master.Close()
}

func closeProcess(p *Process) error {
	done := make(chan error, 1)
	go func() { done <- p.Close() }()
	select {
	case err := <-done:
		return err
	case <-time.After(p.closeLimit + 500*time.Millisecond):
		killOwnedProcess(p)
		return context.DeadlineExceeded
	}
}

func TestCloseGuardKillsWhenCloseHangs(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	p, err := start(ctx, []string{"/bin/sh", "-c", `trap '' HUP TERM; printf ready; while :; do :; done`}, Options{Rows: 24, Cols: 80, CloseTimeout: 50 * time.Millisecond}, func(int) ([]sessionProcess, error) { return nil, nil })
	if err != nil {
		t.Fatal(err)
	}
	watchdog := time.AfterFunc(2*time.Second, func() { killOwnedProcess(p) })
	t.Cleanup(func() {
		defer watchdog.Stop()
		killOwnedProcess(p)
		waitCtx, done := context.WithTimeout(context.Background(), time.Second)
		defer done()
		_ = p.Wait(waitCtx)
	})
	if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	defer close(release)
	p.enumerate = func(int) ([]sessionProcess, error) {
		<-release
		return nil, nil
	}
	if err := closeProcess(p); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("stuck close guard: %v", err)
	}
	waitCtx, done := context.WithTimeout(context.Background(), time.Second)
	defer done()
	_ = p.Wait(waitCtx)
	if err := syscall.Kill(p.PID(), 0); err != syscall.ESRCH {
		t.Fatal("guard left its shell alive or unreaped")
	}
}
