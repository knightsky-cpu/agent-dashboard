package term

import (
	"context"
	"errors"
	"syscall"
	"testing"
	"time"
)

func TestCloseFinalSweepBudgetFourHundredGroups(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 200 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	members := make([]sessionProcess, 400)
	for i := range members {
		members[i] = sessionProcess{1000 + i, 1000 + i}
	}
	scans, kills := 0, 0
	expired := false
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		if expired {
			return nil, nil
		}
		// Three empty scans, then a final sweep. The second sweep has groups
		// already given TERM by the first sweep, so it must budget 400 KILLs.
		if scans%4 == 0 {
			return members, nil
		}
		time.Sleep(12 * time.Millisecond)
		return nil, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == syscall.SIGKILL {
			kills++
			time.Sleep(time.Millisecond)
		}
		return nil
	}
	started := time.Now()
	// Only the deadline snapshot stops returning the groups: its mandatory
	// unbudgeted emergency kill must not itself account for the slow 400 calls.
	original := p.enumerate
	p.enumerate = func(sid int) ([]sessionProcess, error) {
		expired = time.Since(started) >= p.closeLimit
		return original(sid)
	}
	err := p.Close()
	if !errors.Is(err, context.DeadlineExceeded) || kills == 0 || kills >= 400 || time.Since(started) > p.closeLimit+100*time.Millisecond {
		t.Fatalf("unbudgeted final sweep: err=%v kills=%d elapsed=%v scans=%d", err, kills, time.Since(started), scans)
	}
}

func TestCloseFailedSweepRestartsEmptyCountAndSpan(t *testing.T) {
	for _, spacing := range []time.Duration{0, 25 * time.Millisecond} {
		t.Run(spacing.String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 400 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			scans := 0
			var after []time.Time
			// Wait until own-group completion is possible before the first empty
			// run, to isolate the two reset guards from that independent condition.
			p.enumerate = func(int) ([]sessionProcess, error) {
				scans++
				if scans <= 3 {
					time.Sleep(60 * time.Millisecond)
				}
				if scans == 4 {
					return nil, errors.New("synthetic final refusal")
				}
				if scans > 4 {
					time.Sleep(spacing)
					after = append(after, time.Now())
				}
				return nil, nil
			}
			if err := p.Close(); err != nil {
				t.Fatal(err)
			}
			if len(after) < 4 || after[len(after)-2].Sub(after[0]) < 20*time.Millisecond {
				t.Fatalf("failed sweep reused confirmation: later scans=%d times=%v", len(after), after)
			}
		})
	}
}

func TestFallbackNeverSignalsReapedPID(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	p.foreground = func() (int, error) { return 303, nil }
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, errors.New("synthetic refusal") }
	p.sendSignal = func(target int, _ syscall.Signal) error {
		if target == -p.PID() {
			t.Error("fallback signalled reaped child group")
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestSnapshotRejectsUnsafeMemberGroups(t *testing.T) {
	p := fakeProcess(t)
	p.enumerate = func(int) ([]sessionProcess, error) { return []sessionProcess{{202, 0}, {203, 1}, {204, 204}}, nil }
	calls := 0
	p.sendSignal = func(target int, _ syscall.Signal) error {
		if target != -204 {
			t.Errorf("unsafe signal target %d", target)
		}
		calls++
		return nil
	}
	p.signalJob(syscall.SIGTERM, make(map[int]bool), time.Time{})
	if calls != 1 {
		t.Fatalf("safe targets signalled %d times", calls)
	}
}

func TestCloseRepeatedKillRetainsPollWait(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 160 * time.Millisecond
	scans := 0
	p.enumerate = func(int) ([]sessionProcess, error) { scans++; return []sessionProcess{{202, 202}}, nil }
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if scans > 100 {
		t.Fatalf("busy spin after killAt: %d scans", scans)
	}
}

func TestCloseOwnGroupRequiresESRCHAndStopsAfterGone(t *testing.T) {
	for _, refusal := range []bool{false, true} {
		t.Run(map[bool]string{false: "gone-latched", true: "probe-refused"}[refusal], func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 120 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			gone, kills := false, 0
			p.ownGroupSignal = func(sig syscall.Signal) error {
				if gone {
					t.Error("own group targeted after confirmed ESRCH")
				}
				if sig == syscall.SIGKILL {
					kills++
				}
				if sig == 0 {
					if refusal {
						return syscall.EPERM
					}
					if kills == 0 {
						return nil // A successful pre-signal probe proves hidden members.
					}
					gone = true
					return syscall.ESRCH
				}
				return nil
			}
			err := p.Close()
			if refusal {
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("probe refusal accepted: %v", err)
				}
			} else if err != nil || !gone || kills != 1 {
				t.Fatalf("group confirmation: err=%v gone=%t kills=%d", err, gone, kills)
			}
		})
	}
}

func TestCloseOwnGroupCallsRespectRemainingBudget(t *testing.T) {
	for _, slow := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		t.Run(slow.String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 200 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			expired := false
			scansAfter := 0
			p.enumerate = func(int) ([]sessionProcess, error) {
				if expired {
					scansAfter++
				} else {
					time.Sleep(20 * time.Millisecond)
				}
				return nil, nil
			}
			p.ownGroupSignal = func(sig syscall.Signal) error {
				if sig == 0 && expired && scansAfter == 0 {
					t.Error("own-group probe started after budget expired")
				}
				if sig == slow && !expired {
					time.Sleep(220 * time.Millisecond)
					expired = true
				}
				return nil // Still present, including during the deadline emergency pass.
			}
			if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("own-group overrun returned %v", err)
			}
			if scansAfter != 1 {
				t.Fatalf("ordinary scan after own-group overrun: %d scans after expiry, want only deadline snapshot", scansAfter)
			}
		})
	}
}
