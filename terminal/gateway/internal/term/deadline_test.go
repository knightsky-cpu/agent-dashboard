package term

import (
	"context"
	"errors"
	"slices"
	"syscall"
	"testing"
	"time"
)

func TestCloseSlowHUPPreservesEscalationOrderAndGrace(t *testing.T) {
	for _, delay := range []time.Duration{140 * time.Millisecond, 240 * time.Millisecond} {
		t.Run(delay.String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 400 * time.Millisecond
			members := []sessionProcess{{102, 102}}
			p.enumerate = func(int) ([]sessionProcess, error) { return members, nil }
			var sent []syscall.Signal
			var hupFinished, termSent time.Time
			var minimumGrace time.Duration
			started := time.Now()
			p.sendSignal = func(_ int, sig syscall.Signal) error {
				sent = append(sent, sig)
				switch sig {
				case syscall.SIGHUP:
					// Model a slow first round, beyond the old TERM or KILL time.
					time.Sleep(delay)
					hupFinished = time.Now()
					minimumGrace = (p.closeLimit - time.Since(started)) / 8
				case syscall.SIGTERM:
					termSent = time.Now()
				case syscall.SIGKILL:
					members = nil
					close(p.childDone)
					close(p.readDone)
				}
				return nil
			}
			if err := p.Close(); err != nil {
				t.Fatalf("slow HUP failed to finish inside budget: %v", err)
			}
			if !slices.Equal(sent, []syscall.Signal{syscall.SIGHUP, syscall.SIGTERM, syscall.SIGKILL}) {
				t.Fatalf("escalation skipped or reordered a round: %v", sent)
			}
			// Half the intended remaining-budget grace tolerates scheduling
			// overhead while refusing an already-ready TERM timer after HUP.
			if minimumGrace <= 0 || termSent.Sub(hupFinished) < minimumGrace {
				t.Fatalf("no HUP drain grace: got %v, want at least %v", termSent.Sub(hupFinished), minimumGrace)
			}
		})
	}
}

func TestCloseExpiredRoundDoesNotStartAnotherSessionScan(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	calls, afterLimit, kills := 0, 0, 0
	var expired bool
	p.enumerate = func(int) ([]sessionProcess, error) {
		calls++
		if expired {
			afterLimit++
		}
		if calls == 2 {
			// The first scan is the live fast-path check; the HUP round's
			// scan then exhausts the entry budget before it sends a signal.
			time.Sleep(80 * time.Millisecond)
			expired = true
		}
		return []sessionProcess{{102, 102}}, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig != syscall.SIGKILL {
			t.Errorf("signal sent after expired HUP scan: %v", sig)
		}
		kills++
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expired round result: %v", err)
	}
	// Only finishDeadline's mandatory fresh KILL snapshot is allowed after
	// expiry; the loop condition must not start another ordinary scan.
	if calls != 3 || afterLimit != 1 || kills != 1 {
		t.Fatalf("extra scan after deadline: scans=%d after-limit=%d kills=%d", calls, afterLimit, kills)
	}
}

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
