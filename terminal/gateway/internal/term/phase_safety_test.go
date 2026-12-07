package term

import (
	"context"
	"errors"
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
