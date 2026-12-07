package term

import (
	"context"
	"errors"
	"slices"
	"syscall"
	"testing"
	"time"
)

// F1: a final sweep must not borrow permission from a later phase.
func TestCloseFinalSweepRespectsPhaseTimes(t *testing.T) {
	for _, reveal := range []time.Duration{0, 110 * time.Millisecond} {
		t.Run(reveal.String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 400 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			entry := time.Now()
			scans := 0
			alive := true
			p.enumerate = func(int) ([]sessionProcess, error) {
				scans++
				if scans%4 == 0 && time.Since(entry) >= reveal && alive {
					return []sessionProcess{{202, 202}}, nil
				}
				time.Sleep(12 * time.Millisecond)
				return nil, nil
			}
			var term, kill time.Time
			p.sendSignal = func(target int, sig syscall.Signal) error {
				if target != -202 {
					t.Fatalf("unexpected target %d", target)
				}
				if sig == syscall.SIGTERM {
					if term.IsZero() {
						term = time.Now()
					}
					if time.Since(entry) < 100*time.Millisecond {
						t.Error("final sweep TERM before termAt")
					}
				}
				if sig == syscall.SIGKILL {
					kill = time.Now()
					alive = false
					if time.Since(entry) < 200*time.Millisecond {
						t.Error("final sweep KILL before killAt")
					}
					if term.IsZero() || time.Since(term) < 25*time.Millisecond {
						t.Error("final sweep cut TERM grace")
					}
				}
				return nil
			}
			// Keep confirmation busy until the group has appeared and been killed.
			p.ownGroupSignal = func(sig syscall.Signal) error {
				if !alive {
					return syscall.ESRCH
				}
				return nil
			}
			if err := p.Close(); err != nil || term.IsZero() || kill.IsZero() {
				t.Fatalf("final sweep: err=%v TERM=%v KILL=%v", err, term, kill)
			}
		})
	}
}

// F2: scanned and scan-hidden own-group cleanup share a single phase order.
func TestCloseOwnGroupUsesScheduledGrace(t *testing.T) {
	for _, hidden := range []bool{false, true} {
		t.Run(map[bool]string{false: "scanned", true: "hidden"}[hidden], func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 400 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			entry := time.Now()
			alive := true
			var term, kill time.Time
			p.enumerate = func(int) ([]sessionProcess, error) {
				if !hidden && alive {
					return []sessionProcess{{102, 101}}, nil
				}
				return nil, nil
			}
			observe := func(sig syscall.Signal) error {
				if sig == 0 {
					if !alive {
						return syscall.ESRCH
					}
					return nil
				}
				switch sig {
				case syscall.SIGTERM:
					if !kill.IsZero() {
						t.Error("TERM after KILL")
					}
					if term.IsZero() {
						term = time.Now()
					}
					if time.Since(entry) < 100*time.Millisecond {
						t.Error("own TERM before termAt")
					}
				case syscall.SIGKILL:
					if time.Since(entry) < 200*time.Millisecond {
						t.Error("own KILL before killAt")
					}
					if term.IsZero() || time.Since(term) < 25*time.Millisecond {
						t.Error("own TERM grace cut")
					}
					kill = time.Now()
					alive = false
				}
				return nil
			}
			p.sendSignal = func(_ int, sig syscall.Signal) error { return observe(sig) }
			p.ownGroupSignal = observe
			if err := p.Close(); err != nil || alive {
				t.Fatalf("own-group completion: %v alive=%t", err, alive)
			}
		})
	}
}

func TestCloseLateLeaderDeathDoesNotRestartTermGrace(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 800 * time.Millisecond
	alive := true
	var killed bool
	var order []syscall.Signal
	p.enumerate = func(int) ([]sessionProcess, error) {
		if alive {
			return []sessionProcess{{101, 101}}, nil
		}
		return nil, nil
	}
	observe := func(sig syscall.Signal) error {
		if sig == 0 {
			if !alive {
				return syscall.ESRCH
			}
			return nil
		}
		order = append(order, sig)
		if sig == syscall.SIGTERM && killed {
			t.Error("own-group TERM after scheduled KILL")
		}
		if sig == syscall.SIGKILL && alive {
			time.Sleep(360 * time.Millisecond)
			alive = false
			killed = true
			close(p.childDone)
			close(p.readDone)
		}
		return nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error { return observe(sig) }
	p.ownGroupSignal = observe
	if err := p.Close(); err != nil {
		t.Fatalf("dead session spuriously timed out: %v order=%v", err, order)
	}
}

// M2a: separate own-group TERM history would send TERM after the scheduled
// KILL. Keep a scan-hidden member alive so the post-reap step must run.
func TestCloseHiddenOwnGroupSurvivesScheduledKill(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 800 * time.Millisecond
	leaderAlive, hiddenAlive := true, true
	var order []syscall.Signal
	p.enumerate = func(int) ([]sessionProcess, error) {
		if leaderAlive {
			return []sessionProcess{{101, 101}}, nil
		}
		return nil, nil // The survivor is missed by every snapshot.
	}
	p.sendSignal = func(target int, sig syscall.Signal) error {
		if target != -101 || !leaderAlive {
			t.Fatalf("unexpected scanned signal: target=%d signal=%v", target, sig)
		}
		order = append(order, sig)
		if sig == syscall.SIGKILL {
			leaderAlive = false
			close(p.childDone)
			close(p.readDone)
		}
		return nil
	}
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if sig == 0 {
			if !hiddenAlive {
				return syscall.ESRCH
			}
			return nil
		}
		if leaderAlive {
			t.Fatal("own-group step ran before scheduled KILL reaped the leader")
		}
		order = append(order, sig)
		if sig == syscall.SIGTERM {
			t.Errorf("own-group TERM after scheduled KILL: order=%v", order)
		}
		if sig == syscall.SIGKILL {
			hiddenAlive = false
		}
		return nil
	}
	if err := p.Close(); err != nil {
		t.Fatalf("hidden own-group completion: %v order=%v", err, order)
	}
	want := []syscall.Signal{syscall.SIGHUP, syscall.SIGTERM, syscall.SIGKILL, syscall.SIGKILL}
	if leaderAlive || hiddenAlive || !slices.Equal(order, want) {
		t.Fatalf("hidden own-group path not completed: leader=%t hidden=%t order=%v want=%v", leaderAlive, hiddenAlive, order, want)
	}
}

// M2d: once killAt has passed, a newly discovered own group still gets its
// own TERM grace. Killing a different group ends the leader and reader first.
func TestCloseHiddenOwnGroupFirstTermAfterScheduledKillGetsGrace(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 800 * time.Millisecond
	otherAlive, hiddenAlive := true, true
	var scheduledKill, ownTerm, ownKill time.Time
	p.enumerate = func(int) ([]sessionProcess, error) {
		if otherAlive {
			return []sessionProcess{{202, 202}}, nil
		}
		return nil, nil
	}
	p.sendSignal = func(target int, sig syscall.Signal) error {
		if target != -202 || !otherAlive {
			t.Fatalf("unexpected scanned signal: target=%d signal=%v", target, sig)
		}
		if sig == syscall.SIGKILL {
			scheduledKill = time.Now()
			otherAlive = false
			close(p.childDone)
			close(p.readDone)
		}
		return nil
	}
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if sig == 0 {
			if !hiddenAlive {
				return syscall.ESRCH
			}
			return nil
		}
		switch sig {
		case syscall.SIGTERM:
			if scheduledKill.IsZero() || !ownTerm.IsZero() {
				t.Fatal("own group must first receive TERM after scheduled KILL")
			}
			ownTerm = time.Now()
		case syscall.SIGKILL:
			ownKill = time.Now()
			// 800ms / 16 = 50ms, independent of the global killAt schedule.
			if ownTerm.IsZero() || ownKill.Sub(ownTerm) < 50*time.Millisecond {
				t.Errorf("late own-group TERM grace cut: elapsed=%v want>=50ms", ownKill.Sub(ownTerm))
			}
			hiddenAlive = false
		default:
			t.Fatalf("unexpected own-group signal: %v", sig)
		}
		return nil
	}
	if err := p.Close(); err != nil {
		t.Fatalf("late own-group completion: %v", err)
	}
	if otherAlive || hiddenAlive || scheduledKill.IsZero() || ownTerm.Before(scheduledKill) || ownKill.Before(ownTerm) {
		t.Fatalf("late own-group path not completed: other=%t hidden=%t scheduled=%v TERM=%v KILL=%v", otherAlive, hiddenAlive, scheduledKill, ownTerm, ownKill)
	}
}

// F3/F5: keep a different group live after the own-group latch, so another
// pass really executes. A removed !ownGone guard must then be observable.
func TestCloseOwnGoneLatchWhileOtherGroupRemains(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 180 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	gone := false
	calls := 0
	p.enumerate = func(int) ([]sessionProcess, error) { return []sessionProcess{{202, 202}}, nil }
	p.ownGroupSignal = func(sig syscall.Signal) error {
		calls++
		if gone {
			t.Error("own group accessed after ESRCH latch")
			return nil // Model the ID being reused: a later probe cannot reauthorize it.
		}
		if sig != 0 {
			t.Errorf("absent group received %v", sig)
		}
		gone = true
		return syscall.ESRCH
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Fatalf("latch err=%v calls=%d", err, calls)
	}
}

func TestCloseOwnGroupProbesBeforeEveryPostReapSignal(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 160 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	last := syscall.SIGHUP
	alive := true
	signals := 0
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if sig == 0 {
			last = 0
			if !alive {
				return syscall.ESRCH
			}
			return nil
		}
		if last != 0 {
			t.Errorf("post-reap %v without immediately preceding probe", sig)
		}
		last = sig
		signals++
		if sig == syscall.SIGKILL {
			alive = false
		}
		return nil
	}
	if err := p.Close(); err != nil || signals != 2 {
		t.Fatalf("probe-authorized escalation: err=%v signals=%d", err, signals)
	}
}
