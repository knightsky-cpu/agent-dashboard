package term

import (
	"context"
	"errors"
	"math/rand/v2"
	"syscall"
	"testing"
	"time"
)

func TestCloseKillsEveryFreshHoppingGroup(t *testing.T) {
	for seed := uint64(1); seed <= 3; seed++ {
		t.Run(time.Duration(seed).String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = time.Second
			close(p.childDone)
			close(p.readDone)
			random := rand.New(rand.NewPCG(seed, seed+1))
			group, misses, consecutiveMisses, kills := 1000, 0, 0, 0
			p.enumerate = func(int) ([]sessionProcess, error) {
				// A successor moves after KILL; keep its group stable long enough
				// for TERM grace. Moving faster is accepted best-effort cleanup.
				if kills == 4 {
					return nil, nil
				}
				if consecutiveMisses < 2 && random.IntN(3) == 0 {
					misses++
					consecutiveMisses++
					return nil, nil
				}
				consecutiveMisses = 0
				return []sessionProcess{{group, group}}, nil
			}
			p.sendSignal = func(target int, sig syscall.Signal) error {
				if sig == 0 {
					return syscall.ESRCH // An old group's absence proves nothing.
				}
				if target != -group {
					t.Fatalf("signalled an old group: %d; fresh group is %d", target, group)
				}
				if sig == syscall.SIGKILL {
					kills++ // Model a successor forked just before each of the first 3 kills.
					group++
				}
				return nil
			}
			if err := p.Close(); err != nil || kills != 4 || misses == 0 {
				t.Fatalf("hopper escaped repeated fresh kills: err=%v kills=%d missed scans=%d", err, kills, misses)
			}
		})
	}
}

func TestCloseNeedsThreeEmptyScans(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 200 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		time.Sleep(25 * time.Millisecond)
		return nil, nil
	}
	if err := p.Close(); err != nil || scans < 4 { // Three confirmations plus the final fresh scan.
		t.Fatalf("too few empty scans: err=%v scans=%d", err, scans)
	}
}

func TestCloseEmptyScansSpanTwentyMillisecondsAfterReap(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 200 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	var scans []time.Time
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans = append(scans, time.Now())
		return nil, nil
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if len(scans) < 4 || scans[len(scans)-2].Sub(scans[0]) < 20*time.Millisecond {
		t.Fatalf("empty confirmation too short: %v", scans)
	}
}

func TestCloseEarlyCompletionKillsFromFinalFreshScan(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 400 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans, kills := 0, 0
	var termAt time.Time
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		time.Sleep(12 * time.Millisecond)
		if scans >= 4 && kills == 0 {
			return []sessionProcess{{202, 202}}, nil
		}
		return nil, nil
	}
	p.sendSignal = func(group int, sig syscall.Signal) error {
		if group != -202 || scans < 4 {
			t.Fatalf("wrong final target: %d scan=%d", group, scans)
		}
		if sig == syscall.SIGTERM {
			termAt = time.Now()
			return nil
		}
		if sig != syscall.SIGKILL || termAt.IsZero() || time.Since(termAt) < p.closeLimit/16 {
			t.Fatalf("final kill lacked TERM grace: %v", sig)
		}
		kills++
		return nil
	}
	if err := p.Close(); err != nil || kills != 1 || scans < 8 {
		t.Fatalf("final fresh member escaped or emptiness not reconfirmed: err=%v kills=%d scans=%d", err, kills, scans)
	}
}

func TestCloseEmptyConfirmationStartsAfterChildAndReaderDone(t *testing.T) {
	for _, pending := range []string{"child", "reader"} {
		t.Run(pending, func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 300 * time.Millisecond
			wait := p.childDone
			if pending == "child" {
				close(p.readDone)
			} else {
				close(p.childDone)
				wait = p.readDone
			}
			var completed time.Time
			entry := time.Now()
			p.enumerate = func(int) ([]sessionProcess, error) {
				if completed.IsZero() && time.Since(entry) >= 50*time.Millisecond {
					completed = time.Now()
					close(wait)
				}
				return nil, nil
			}
			if err := p.Close(); err != nil || completed.IsZero() || time.Since(completed) < 20*time.Millisecond {
				t.Fatalf("completion preceded reap/EOF plus confirmation: err=%v completed=%v", err, !completed.IsZero())
			}
		})
	}
}

func TestCloseExpiredSignalRoundDoesNotScanAgain(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	scans, expiredScans := 0, 0
	expired := false
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		if expired {
			expiredScans++
		}
		return []sessionProcess{{102, 102}}, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == syscall.SIGHUP {
			time.Sleep(80 * time.Millisecond)
			expired = true
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) || scans != 2 || expiredScans != 1 {
		t.Fatalf("ordinary scan after expired round: err=%v scans=%d expired=%d", err, scans, expiredScans)
	}
}

func TestCloseConfirmationAndFinalScanRejectOverrun(t *testing.T) {
	for _, slowScan := range []int{3, 4} {
		t.Run(time.Duration(slowScan).String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 150 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			scans := 0
			p.enumerate = func(int) ([]sessionProcess, error) {
				scans++
				if scans == slowScan {
					time.Sleep(170 * time.Millisecond)
				} else {
					time.Sleep(12 * time.Millisecond)
				}
				return nil, nil
			}
			if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) || scans != slowScan+1 {
				t.Fatalf("overrunning confirmation/final scan returned success or scanned again: %v (scans=%d)", err, scans)
			}
		})
	}
}

func TestCloseFinalKillRejectsOverrun(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 150 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		time.Sleep(12 * time.Millisecond)
		if scans >= 4 {
			return []sessionProcess{{202, 202}}, nil
		}
		return nil, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == syscall.SIGKILL {
			time.Sleep(170 * time.Millisecond)
		}
		return nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("overrunning final kill returned success: %v", err)
	}
}

func TestCloseBudgetsSlowTermAndKillRounds(t *testing.T) {
	for _, slowSignal := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		t.Run(slowSignal.String(), func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 200 * time.Millisecond
			members := make([]sessionProcess, 400)
			for i := range members {
				members[i] = sessionProcess{1000 + i, 1000 + i}
			}
			entry := time.Now()
			final := false
			p.enumerate = func(int) ([]sessionProcess, error) {
				final = time.Since(entry) >= p.closeLimit
				return members, nil
			}
			slowCalls := 0
			p.sendSignal = func(_ int, sig syscall.Signal) error {
				if sig == slowSignal && !final {
					slowCalls++
					time.Sleep(time.Millisecond)
				}
				return nil
			}
			err := p.Close()
			if !errors.Is(err, context.DeadlineExceeded) || slowCalls == 0 || slowCalls == 400 || time.Since(entry) > 320*time.Millisecond {
				t.Fatalf("unbudgeted round: err=%v slow calls=%d elapsed=%v", err, slowCalls, time.Since(entry))
			}
		})
	}
}

func TestAfterRoundCapsGraceBelowDeadline(t *testing.T) {
	entry := time.Unix(0, 0)
	limit := entry.Add(400 * time.Millisecond)
	for _, tc := range []struct {
		name              string
		anchor, end, want time.Duration
	}{
		{"entry-anchor", 100 * time.Millisecond, 0, 100 * time.Millisecond},
		{"round-grace", 100 * time.Millisecond, 150 * time.Millisecond, 175 * time.Millisecond},
		{"near-deadline", 100 * time.Millisecond, 399 * time.Millisecond, 400*time.Millisecond - time.Nanosecond},
		{"expired-round", 100 * time.Millisecond, 450 * time.Millisecond, 400*time.Millisecond - time.Nanosecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := afterRound(entry.Add(tc.anchor), entry.Add(tc.end), limit, 25*time.Millisecond)
			if !got.Equal(entry.Add(tc.want)) {
				t.Fatalf("round schedule: got %v want %v", got.Sub(entry), tc.want)
			}
		})
	}
}

func TestCloseFinalScanOverrunSkipsFallback(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 150 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	scans := 0
	p.enumerate = func(int) ([]sessionProcess, error) {
		scans++
		if scans == 4 {
			time.Sleep(170 * time.Millisecond)
			return nil, errors.New("synthetic scan failure")
		}
		time.Sleep(12 * time.Millisecond)
		return nil, nil
	}
	p.foreground = func() (int, error) {
		t.Error("fallback queried after final scan exhausted the budget")
		return 0, nil
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) || scans != 5 {
		t.Fatalf("final scan overrun: err=%v scans=%d", err, scans)
	}
}

func TestCloseEmptyCountResetsOnMemberOrError(t *testing.T) {
	for _, refused := range []bool{false, true} {
		t.Run(map[bool]string{false: "member", true: "error"}[refused], func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 400 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			scans := 0
			p.enumerate = func(int) ([]sessionProcess, error) {
				scans++
				time.Sleep(25 * time.Millisecond)
				if scans == 3 {
					if refused {
						return nil, errors.New("synthetic refusal")
					}
					return []sessionProcess{{202, 202}}, nil
				}
				return nil, nil
			}
			if err := p.Close(); err != nil || scans < 7 {
				t.Fatalf("empty-scan count survived member/error: err=%v scans=%d", err, scans)
			}
		})
	}
}
