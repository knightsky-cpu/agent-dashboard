package term

import (
	"context"
	"errors"
	"syscall"
	"testing"
	"time"
)

func TestCloseOwnGroupHiddenByEveryScan(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 250 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	alive, killed, probed := true, false, false
	var termAt time.Time
	p.sendSignal = func(target int, sig syscall.Signal) error {
		if target != -p.PID() {
			t.Fatalf("unexpected target %d", target)
		}
		switch sig {
		case syscall.SIGTERM:
			termAt = time.Now()
		case syscall.SIGKILL:
			if termAt.IsZero() || time.Since(termAt) < p.closeLimit/16 {
				t.Error("own group KILL without TERM grace")
			}
			killed, alive = true, false
		case 0:
			probed = true
			if !alive {
				return syscall.ESRCH
			}
		}
		return nil
	}
	p.ownGroupSignal = func(sig syscall.Signal) error { return p.sendSignal(-p.PID(), sig) }
	if err := p.Close(); err != nil || alive || !killed || !probed {
		t.Fatalf("scan-invisible own group escaped: err=%v alive=%t killed=%t probed=%t", err, alive, killed, probed)
	}
}

func TestCloseFailedFinalScanKeepsEscalatingWithoutFallbackKill(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 200 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		time.Sleep(12 * time.Millisecond)
		if scans >= 4 {
			return nil, errors.New("synthetic final refusal")
		}
		return nil, nil
	}
	p.foreground = func() (int, error) {
		if scans == 4 {
			t.Error("failed final scan queried foreground fallback")
		}
		return 303, nil
	}
	term := false
	p.sendSignal = func(target int, sig syscall.Signal) error {
		if target == -303 {
			if sig == syscall.SIGTERM {
				term = true
			}
			if sig == syscall.SIGKILL && !term && scans == 4 {
				t.Error("failed final scan issued fallback KILL")
			}
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("failed final scan returned %v", err)
	}
	if !term {
		t.Error("failed final scan prevented escalation")
	}
}

func TestCloseLateGroupGetsTermGrace(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 240 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	entry := time.Now()
	alive := true
	var termAt time.Time
	p.enumerate = func(int) ([]sessionProcess, error) {
		// Initially another group prevents early completion. New group appears
		// after the scheduled TERM round, just before the scheduled KILL round.
		if time.Since(entry) < 100*time.Millisecond {
			return []sessionProcess{{202, 202}}, nil
		}
		if alive {
			return []sessionProcess{{303, 303}}, nil
		}
		return nil, nil
	}
	p.sendSignal = func(target int, sig syscall.Signal) error {
		if target != -303 {
			return nil
		}
		if sig == syscall.SIGTERM {
			termAt = time.Now()
		}
		if sig == syscall.SIGKILL {
			if termAt.IsZero() || time.Since(termAt) < p.closeLimit/16 {
				t.Error("late group killed without TERM and grace")
			}
			alive = false
		}
		return nil
	}
	if err := p.Close(); err != nil || alive {
		t.Fatalf("late group: %v alive=%t", err, alive)
	}
}

func TestCloseFinalMemberPersistsUntilOrderedKill(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 300 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	alive := true
	var termAt time.Time
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		time.Sleep(12 * time.Millisecond)
		if scans >= 4 && alive {
			return []sessionProcess{{202, 202}}, nil
		}
		return nil, nil
	}
	p.sendSignal = func(target int, sig syscall.Signal) error {
		if target != -202 {
			return nil
		}
		switch sig {
		case syscall.SIGTERM:
			termAt = time.Now()
		case syscall.SIGKILL:
			if termAt.IsZero() || time.Since(termAt) < p.closeLimit/16 {
				t.Error("final member KILL preceded TERM grace")
			}
			alive = false
		}
		return nil
	}
	if err := p.Close(); err != nil || alive {
		t.Fatalf("persistent final member: err=%v alive=%t", err, alive)
	}
}

// Make the failed sweep occur after independent own-group confirmation, so
// that condition cannot mask a removed final-scan error guard.
func TestCloseFinalScanRefusalAfterOwnGroupGone(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 400 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		if scans <= 3 {
			time.Sleep(60 * time.Millisecond)
			return nil, nil
		}
		return nil, errors.New("synthetic final refusal")
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("failed final scan accepted: %v scans=%d", err, scans)
	}
}
