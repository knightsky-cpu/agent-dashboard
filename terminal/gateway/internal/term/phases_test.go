package term

import (
	"context"
	"errors"
	"fmt"
	"syscall"
	"testing"
	"time"
)

// Catches timer starvation and a KILL made due before a slow TERM round ends.
// Only enumeration and signalling are faked; Close owns all phase decisions.
func TestClosePhasesOrderAndGrace(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		hup, scan, term, stall time.Duration
		groups                 int
	}{
		{"slow-hup-quarter", 400 * time.Millisecond, 0, 0, 0, 1},
		{"slow-hup-half", 700 * time.Millisecond, 0, 0, 0, 1},
		{"scan-5ms", 0, 5 * time.Millisecond, 0, 0, 1},
		{"scan-30ms", 0, 30 * time.Millisecond, 0, 0, 1},
		{"scan-100ms", 0, 100 * time.Millisecond, 0, 0, 1},
		{"single-scan-past-both-due-times", 0, 0, 0, 700 * time.Millisecond, 1},
		{"slow-term", 0, 0, 400 * time.Millisecond, 0, 1},
		{"400-groups", 0, 0, 400 * time.Millisecond, 0, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := fakeProcess(t)
			p.closeLimit = 1200 * time.Millisecond
			close(p.childDone)
			close(p.readDone)
			members := make([]sessionProcess, tc.groups)
			for i := range members {
				members[i] = sessionProcess{1000 + i, 1000 + i}
			}
			var order []syscall.Signal
			var hupEnd, termFirst, termEnd, killFirst time.Time
			stalled := false
			p.enumerate = func(int) ([]sessionProcess, error) {
				time.Sleep(tc.scan)
				if !hupEnd.IsZero() && !stalled {
					stalled = true
					time.Sleep(tc.stall)
				}
				return members, nil
			}
			counts := map[syscall.Signal]int{}
			p.sendSignal = func(group int, sig syscall.Signal) error {
				if sig == 0 {
					if len(members) == 0 {
						return syscall.ESRCH
					}
					return nil
				}
				if group > -1000 || group < -(999+tc.groups) {
					t.Fatalf("unowned group: %d", group)
				}
				order = append(order, sig)
				counts[sig]++
				switch sig {
				case syscall.SIGHUP:
					if counts[sig] == tc.groups {
						time.Sleep(tc.hup)
						hupEnd = time.Now()
					}
				case syscall.SIGTERM:
					if counts[sig] == 1 {
						termFirst = time.Now()
					}
					if counts[sig] == tc.groups {
						time.Sleep(tc.term)
						termEnd = time.Now()
					}
				case syscall.SIGKILL:
					if counts[sig] == 1 {
						killFirst = time.Now()
					}
					if counts[sig] == tc.groups {
						members = nil
					}
				default:
					t.Fatalf("unexpected signal: %v", sig)
				}
				return nil
			}
			entry := time.Now()
			err := p.Close()
			elapsed := time.Since(entry)
			if err != nil {
				t.Fatalf("phase sequence exhausted available budget: %v (%v), counts=%v", err, elapsed, counts)
			}
			if elapsed >= p.closeLimit {
				t.Fatalf("nil after deadline: %v", elapsed)
			}
			previous := syscall.SIGHUP
			rank := map[syscall.Signal]int{syscall.SIGHUP: 0, syscall.SIGTERM: 1, syscall.SIGKILL: 2}
			for _, sig := range order {
				if rank[sig] < rank[previous] || rank[sig] > rank[previous]+1 {
					t.Fatalf("not a HUP TERM KILL prefix: %v", order)
				}
				previous = sig
			}
			for _, sig := range []syscall.Signal{syscall.SIGHUP, syscall.SIGTERM, syscall.SIGKILL} {
				if counts[sig] != tc.groups {
					t.Fatalf("missing round %v: %v", sig, counts)
				}
			}
			if termFirst.Sub(hupEnd) < 75*time.Millisecond {
				t.Errorf("HUP grace %v < 75ms", termFirst.Sub(hupEnd))
			}
			if killFirst.Sub(termEnd) < 75*time.Millisecond {
				t.Errorf("TERM grace %v < 75ms", killFirst.Sub(termEnd))
			}
			if termFirst.Sub(entry) < 300*time.Millisecond || killFirst.Sub(entry) < 600*time.Millisecond {
				t.Errorf("round ran before entry-based due time: TERM=%v KILL=%v", termFirst.Sub(entry), killFirst.Sub(entry))
			}
		})
	}
}

func TestCloseConfirmsEmptyFastPath(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	close(p.readDone)
	var scans []time.Time
	p.enumerate = func(int) ([]sessionProcess, error) { scans = append(scans, time.Now()); return nil, nil }
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if len(scans) < 2 || scans[len(scans)-1].Sub(scans[0]) < 10*time.Millisecond {
		t.Fatalf("unconfirmed empty session: %v", scans)
	}
}

func TestCloseTransientEmptyScanCannotHideMember(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 200 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	calls, kills := 0, 0
	alive := true
	p.enumerate = func(int) ([]sessionProcess, error) {
		calls++
		if calls == 3 || !alive {
			return nil, nil
		}
		return []sessionProcess{{102, 102}}, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == 0 {
			if !alive {
				return syscall.ESRCH
			}
			return nil
		}
		if sig == syscall.SIGKILL {
			kills++
			alive = false
		}
		return nil
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if alive || kills != 1 {
		t.Fatalf("member escaped through empty scan: alive=%v kills=%d scans=%d", alive, kills, calls)
	}
}

// A recorded group may have been reused outside this session. Probe it, but
// never signal it from an empty snapshot, including the deadline's final kill.
func TestCloseExistingRecordedGroupPreventsSuccessWithoutStaleSignal(t *testing.T) {
	for _, probeError := range []error{nil, syscall.EPERM} {
		t.Run(fmt.Sprint(probeError), func(t *testing.T) {
			p := fakeProcess(t)
			close(p.childDone)
			close(p.readDone)
			calls, probes, hups := 0, 0, 0
			p.enumerate = func(int) ([]sessionProcess, error) {
				calls++
				if calls <= 2 {
					return []sessionProcess{{102, 102}}, nil
				}
				return nil, nil
			}
			p.sendSignal = func(group int, sig syscall.Signal) error {
				if group != -102 {
					t.Fatalf("wrong group %d", group)
				}
				if sig == 0 {
					probes++
					return probeError
				}
				if sig != syscall.SIGHUP {
					t.Errorf("signalled stale group: %v", sig)
				}
				hups++
				return nil
			}
			if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("existing recorded group accepted: %v", err)
			}
			if probes == 0 || hups != 1 {
				t.Fatalf("missing group check: probes=%d HUPs=%d", probes, hups)
			}
		})
	}
}

func TestCloseEmptyConfirmationResetsOnMemberOrScanError(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	close(p.readDone)
	calls := 0
	var finalEmpty time.Time
	p.enumerate = func(int) ([]sessionProcess, error) {
		calls++
		switch calls {
		case 1, 2, 4:
			return []sessionProcess{{102, 102}}, nil
		case 6:
			return nil, errors.New("synthetic scan refusal")
		case 7:
			finalEmpty = time.Now()
		}
		return nil, nil
	}
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == 0 {
			return syscall.ESRCH
		}
		return nil
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if calls < 8 || time.Since(finalEmpty) < 10*time.Millisecond {
		t.Fatalf("non-consecutive empty scans accepted: calls=%d", calls)
	}
}

// The new confirmation work shares Close's budget, even with 400 recorded
// groups and a slow liveness check. It must not defer the final deadline kill.
func TestCloseBudgetsRecordedGroupProbes(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 50 * time.Millisecond
	members := make([]sessionProcess, 400)
	for i := range members {
		members[i] = sessionProcess{1000 + i, 1000 + i}
	}
	p.enumerate = func(int) ([]sessionProcess, error) { return members, nil }
	probes := 0
	p.sendSignal = func(_ int, sig syscall.Signal) error {
		if sig == 0 {
			probes++
			time.Sleep(time.Millisecond)
			return syscall.ESRCH
		}
		if sig == syscall.SIGHUP {
			members = nil
		}
		return nil
	}
	close(p.childDone)
	close(p.readDone)
	entry := time.Now()
	err := p.Close()
	elapsed := time.Since(entry)
	if !errors.Is(err, context.DeadlineExceeded) || probes == 0 || probes >= 400 || elapsed > 150*time.Millisecond {
		t.Fatalf("unbudgeted confirmation: err=%v probes=%d elapsed=%v", err, probes, elapsed)
	}
}

func TestCloseScanRefusalCannotConfirmEmpty(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	close(p.readDone)
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, errors.New("synthetic enumeration refusal") }
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("refusal became successful empty session: %v", err)
	}
}

func TestCloseChecksEveryRecordedGroup(t *testing.T) {
	p := fakeProcess(t)
	close(p.childDone)
	close(p.readDone)
	members := []sessionProcess{{102, 102}, {103, 103}}
	p.enumerate = func(int) ([]sessionProcess, error) { return members, nil }
	firstGone, probes := 0, 0
	p.sendSignal = func(group int, sig syscall.Signal) error {
		if sig == syscall.SIGHUP {
			members = nil
			return nil
		}
		if sig != 0 {
			t.Errorf("signalled group absent from current scan: %v", sig)
			return nil
		}
		if group != -102 && group != -103 {
			t.Fatalf("unknown recorded group %d", group)
		}
		probes++
		// Whichever group is probed first is gone; the other still exists. Thus
		// accepting only the first ESRCH always returns a false success.
		if firstGone == 0 {
			firstGone = group
		}
		if group == firstGone {
			return syscall.ESRCH
		}
		return syscall.EPERM
	}
	if err := p.Close(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("only first group checked: %v", err)
	}
	if probes < 2 {
		t.Fatalf("missing recorded-group checks: %d", probes)
	}
}
