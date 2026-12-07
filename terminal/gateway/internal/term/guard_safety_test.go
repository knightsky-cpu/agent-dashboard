package term

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// F6: pending reap or EOF forbids the additional own-group cleanup path.
func TestCloseOwnGroupWaitsForReapAndEOF(t *testing.T) {
	for _, pending := range []string{"child", "reader"} {
		t.Run(pending, func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 400 * time.Millisecond
			wait := p.childDone
			if pending == "child" {
				close(p.readDone)
			} else {
				close(p.childDone)
				wait = p.readDone
			}
			done := false
			entry := time.Now()
			calls := 0
			p.enumerate = func(int) ([]sessionProcess, error) {
				if !done && time.Since(entry) >= 220*time.Millisecond {
					done = true
					close(wait)
				}
				return nil, nil
			}
			p.ownGroupSignal = func(sig syscall.Signal) error {
				calls++
				if !done {
					if sig != 0 {
						t.Errorf("own-group signal %v before %s completed", sig, pending)
					}
					return nil // Hidden live members; harmless probes alone do not fail.
				}
				return syscall.ESRCH
			}
			if err := p.Close(); err != nil || calls != 1 {
				t.Fatalf("completion: %v own calls=%d", err, calls)
			}
		})
	}
}

func TestCloseDeadlineKillsHiddenOwnGroup(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 60 * time.Millisecond
	// Pending EOF prevents ordinary own cleanup. Deadline must still probe/KILL.
	close(p.childDone)
	var calls []syscall.Signal
	p.ownGroupSignal = func(sig syscall.Signal) error { calls = append(calls, sig); return nil }
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if len(calls) != 2 || calls[0] != 0 || calls[1] != syscall.SIGKILL {
		t.Fatalf("deadline hidden-group calls: %v", calls)
	}
}

func TestCloseDeadlineDoesNotKillAbsentOwnGroup(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 60 * time.Millisecond
	close(p.childDone)
	calls := 0
	p.ownGroupSignal = func(sig syscall.Signal) error {
		calls++
		if sig != 0 {
			t.Errorf("deadline signalled absent own group: %v", sig)
		}
		return syscall.ESRCH
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Fatalf("deadline result %v calls=%d", err, calls)
	}
}

// F8: removing the first post-scan check must expose a forbidden foreground
// query, even though a later budget check still returns DeadlineExceeded.
func TestCloseScanOverrunDoesNotReachForeground(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	foreground := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		if scans == 1 {
			time.Sleep(65 * time.Millisecond)
			return nil, errors.New("synthetic refusal")
		}
		return nil, nil
	}
	p.foreground = func() (int, error) { foreground++; return 0, nil }
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) || scans != 2 || foreground != 0 {
		t.Fatalf("post-scan calls: err=%v scans=%d foreground=%d", err, scans, foreground)
	}
}

// F11: only a fake sendSignal is used, and the mutant is additionally confined
// to a new child session so an accidentally real kill(0/-1) cannot hit us.
func TestForegroundRejectsUnsafeGroups(t *testing.T) {
	if os.Getenv("TERM_FOREGROUND_GUARD_HELPER") == "1" {
		for _, group := range []int{0, 1} {
			p := fakeProcess(t)
			close(p.childDone)
			p.foreground = func() (int, error) { return group, nil }
			p.enumerate = func(int) ([]sessionProcess, error) { return nil, errors.New("synthetic refusal") }
			p.sendSignal = func(target int, _ syscall.Signal) error { t.Errorf("unsafe foreground target %d", target); return nil }
			p.signalJob(syscall.SIGTERM, make(map[int]bool), time.Time{})
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestForegroundRejectsUnsafeGroups$", "-test.timeout=4s")
	cmd.Env = append(os.Environ(), "TERM_FOREGROUND_GUARD_HELPER=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	// This test starts only this helper, whose calls are fake; CommandContext
	// kills and Wait reaps that exact child if the timeout expires.
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("foreground guard helper: %v\n%s", err, out)
	}
}

func TestHopperWatchdogCannotHideIntervention(t *testing.T) {
	if os.Getenv("TERM_HOPPER_WATCHDOG_HELPER") == "1" {
		cleaned := make(chan struct{}, 1)
		guardHopperTrial(t, func() error {
			select {
			case cleaned <- struct{}{}:
			default:
			}
			return nil
		}, time.Millisecond)
		select {
		case <-cleaned:
		case <-time.After(time.Second):
			t.Fatal("watchdog did not clean up")
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestHopperWatchdogCannotHideIntervention$", "-test.timeout=4s")
	cmd.Env = append(os.Environ(), "TERM_HOPPER_WATCHDOG_HELPER=1")
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil || err == nil || !strings.Contains(string(out), "hopper watchdog interrupted an unfinished trial") {
		t.Fatalf("watchdog intervention passed or failed for another reason: %v\n%s", err, out)
	}
}
