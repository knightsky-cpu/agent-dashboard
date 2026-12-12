package term

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

type th2OwnCall struct {
	sig syscall.Signal
	at  time.Duration
	ret error
}

func th2Describe(calls []th2OwnCall) string {
	var out []string
	for _, call := range calls {
		out = append(out, fmt.Sprintf("%v@%v=%v", int(call.sig), call.at.Round(time.Millisecond), call.ret))
	}
	return strings.Join(out, " ")
}

// th2HiddenZombieProcess builds a reaped, EOF'd process whose single live-looking
// member is hidden from every session scan, and whose own-group probe reports
// errOwnGroupZombieOnly (a successful kernel probe over a zombie-only /proc scan)
// until the own KILL returns nil; after that the probe returns probeAfterKill.
func th2HiddenZombieProcess(t *testing.T, probeAfterKill, killResult error) (*Process, time.Time, *[]th2OwnCall) {
	t.Helper()
	p := fakeProcess(t)
	p.closeLimit = 400 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, nil }
	p.sendSignal = func(target int, sig syscall.Signal) error {
		t.Errorf("empty session authorized signal %v to %d", sig, target)
		return nil
	}
	entry := time.Now()
	var calls []th2OwnCall
	killed := false
	p.ownGroupSignal = func(sig syscall.Signal) error {
		var ret error
		switch {
		case sig == syscall.SIGKILL:
			ret = killResult
			if ret == nil {
				killed = true
			}
		case sig == 0 && !killed:
			ret = errOwnGroupZombieOnly
		case sig == 0:
			ret = probeAfterKill
		}
		calls = append(calls, th2OwnCall{sig, time.Since(entry), ret})
		return ret
	}
	return p, entry, &calls
}

func th2FirstCall(calls []th2OwnCall, sig syscall.Signal) (th2OwnCall, bool) {
	for _, call := range calls {
		if call.sig == sig {
			return call, true
		}
	}
	return th2OwnCall{}, false
}

// RED 2, primary: a zombie-only own-group probe before our own KILL must not
// end Close. The hidden member has to receive TERM and then KILL on schedule.
func TestTH2ZombieOnlyBeforeKillIsPresentUntilOwnKill(t *testing.T) {
	p, _, calls := th2HiddenZombieProcess(t, syscall.ESRCH, nil)
	err := p.Close()
	term, hasTerm := th2FirstCall(*calls, syscall.SIGTERM)
	kill, hasKill := th2FirstCall(*calls, syscall.SIGKILL)
	if !hasTerm || term.at < 100*time.Millisecond {
		t.Errorf("own TERM missing or before termAt: %s", th2Describe(*calls))
	}
	if !hasKill || kill.at < 200*time.Millisecond || kill.at-term.at < 25*time.Millisecond {
		t.Errorf("own KILL missing, before killAt or inside TERM grace: %s", th2Describe(*calls))
	}
	if err != nil {
		t.Errorf("Close after own KILL and kernel absence: %v", err)
	}
}

// Variant: the probe keeps reporting zombie-only after our KILL. That ends Close
// promptly, and nothing touches the own group once the sentinel has latched.
func TestTH2ZombieOnlyAfterOwnKillLatchesAndStopsSignalling(t *testing.T) {
	p, _, calls := th2HiddenZombieProcess(t, errOwnGroupZombieOnly, nil)
	// Count membership scans (one per Close pass) so "same pass" is decided by
	// scan count, not by wall-clock distance, which load can stretch.
	var scans atomic.Int64
	enumerate := p.enumerate
	p.enumerate = func(pid int) ([]sessionProcess, error) {
		scans.Add(1)
		return enumerate(pid)
	}
	var scansAtCall []int64
	ownSignal := p.ownGroupSignal
	p.ownGroupSignal = func(sig syscall.Signal) error {
		scansAtCall = append(scansAtCall, scans.Load())
		return ownSignal(sig)
	}
	started := time.Now()
	err := p.Close()
	if err != nil {
		t.Errorf("zombie-only after own KILL did not complete: %v", err)
	}
	kill, hasKill := th2FirstCall(*calls, syscall.SIGKILL)
	if !hasKill || kill.at < 200*time.Millisecond {
		t.Fatalf("own KILL missing or early: %s", th2Describe(*calls))
	}
	if elapsed := time.Since(started); elapsed > 300*time.Millisecond {
		t.Errorf("completion not prompt after own KILL: %v", elapsed)
	}
	if n := len(*calls); n < 2 || (*calls)[n-1].sig != 0 || (*calls)[n-2].sig != syscall.SIGKILL {
		t.Errorf("expected the KILL then exactly one latching probe as the last own-group calls: %s", th2Describe(*calls))
	} else if scansAtCall[n-1] != scansAtCall[n-2] {
		// The latching probe must be the in-step probe directly after the KILL,
		// not a probe from a later pass (a later pass scans membership first).
		t.Errorf("latching probe ran %d scans after the KILL, not within the same pass: %s", scansAtCall[n-1]-scansAtCall[n-2], th2Describe(*calls))
	}
}

// The last-resort own KILL: the child is reaped but the reader never reaches
// EOF, so the own step never runs; the hidden member is invisible to scans and
// the probe always reports zombie-only. At the deadline the unbudgeted probe
// must still count that as present and send the own KILL.
func TestTH2DeadlineSendsLastResortOwnKillOnZombieOnly(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 300 * time.Millisecond
	close(p.childDone)
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, nil }
	p.sendSignal = func(target int, sig syscall.Signal) error {
		t.Errorf("empty session authorized signal %v to %d", sig, target)
		return nil
	}
	var calls []th2OwnCall
	entry := time.Now()
	p.ownGroupSignal = func(sig syscall.Signal) error {
		var ret error
		if sig == 0 {
			ret = errOwnGroupZombieOnly
		}
		calls = append(calls, th2OwnCall{sig, time.Since(entry), ret})
		return ret
	}
	err := p.Close()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Close = %v, want DeadlineExceeded: %s", err, th2Describe(calls))
	}
	if _, ok := th2FirstCall(calls, syscall.SIGKILL); !ok {
		t.Errorf("no last-resort own KILL at the deadline: %s", th2Describe(calls))
	}
}

// Variant: a refused KILL proves nothing. The sentinel must not latch and Close
// must not report success.
func TestTH2RefusedOwnKillNeverLatchesZombieOnly(t *testing.T) {
	p, _, calls := th2HiddenZombieProcess(t, errOwnGroupZombieOnly, syscall.EPERM)
	err := p.Close()
	if err == nil {
		t.Fatalf("refused KILL still completed Close: %s", th2Describe(*calls))
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unexpected error %v", err)
	}
	if _, ok := th2FirstCall(*calls, syscall.SIGKILL); !ok {
		t.Errorf("no own KILL attempted: %s", th2Describe(*calls))
	}
}
