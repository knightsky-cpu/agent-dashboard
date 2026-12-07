package term

import (
	"context"
	"errors"
	"syscall"
	"testing"
	"time"
)

func TestCloseBudgetsSlowHUPSignals(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 100 * time.Millisecond
	members := make([]sessionProcess, 400)
	for i := range members {
		members[i] = sessionProcess{1000 + i, 1000 + i}
	}
	p.enumerate = func(int) ([]sessionProcess, error) { return members, nil }
	hups := 0
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == syscall.SIGHUP {
			hups++
			time.Sleep(time.Millisecond)
		}
		return nil
	}
	started := time.Now()
	err := p.Close()
	elapsed := time.Since(started)
	if !errors.Is(err, context.DeadlineExceeded) || hups == 0 || hups == len(members) || elapsed > 250*time.Millisecond {
		t.Fatalf("HUP round exceeded close budget: err=%v HUPs=%d elapsed=%v", err, hups, elapsed)
	}
}

func TestCloseFastPathRejectsEnumerationOverrun(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	calls := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		calls++
		if calls == 1 {
			time.Sleep(80 * time.Millisecond)
		}
		return nil, nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("fast path returned success after slow empty enumeration: %v", err)
	}
}

func TestClosePostLoopRejectsEnumerationOverrun(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	hup := false
	p.enumerate = func(int) ([]sessionProcess, error) {
		if hup {
			time.Sleep(80 * time.Millisecond)
			return nil, nil
		}
		return []sessionProcess{{102, 102}}, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == syscall.SIGHUP {
			hup = true
			close(p.childDone)
			close(p.readDone)
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("post-loop path returned success after slow empty enumeration: %v", err)
	}
	if !hup {
		t.Fatal("did not reach the HUP-to-empty-session path")
	}
}
