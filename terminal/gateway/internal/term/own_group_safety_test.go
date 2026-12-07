package term

import (
	"syscall"
	"testing"
	"time"
)

// T2c-m F3: after reap, an empty successful snapshot provides no authority
// to signal the original group. Its ID may already belong to another job.
// Observe every own-group call, including signal 0, rather than hiding calls
// behind fakeProcess's default ESRCH response.
func TestCloseNeverSignalsAlreadyReapedAbsentOwnGroup(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 400 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, nil }
	var signals []syscall.Signal
	p.ownGroupSignal = func(sig syscall.Signal) error {
		signals = append(signals, sig)
		return syscall.ESRCH
	}
	p.sendSignal = func(target int, sig syscall.Signal) error {
		t.Errorf("empty session authorized signal %v to %d", sig, target)
		return nil
	}
	started := time.Now()
	err := p.Close()
	if err != nil {
		t.Errorf("clean already-reaped session: %v", err)
	}
	for _, sig := range signals {
		if sig != 0 {
			t.Errorf("signalled freed own-group ID after reap and empty scans: %v", signals)
		}
	}
	if elapsed := time.Since(started); elapsed >= 100*time.Millisecond {
		t.Errorf("clean Close waited for escalation instead of empty confirmation: %v", elapsed)
	}
}

// F3 also applies to the normal/final/deadline snapshot paths: a fallback
// foreground ID is not fresh membership evidence for a reaped own group.
func TestCloseGoneOwnGroupCannotReturnThroughFallback(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 100 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	gone := false
	p.enumerate = func(int) ([]sessionProcess, error) {
		if gone {
			return nil, syscall.EPERM
		}
		return []sessionProcess{{202, 202}}, nil
	}
	p.foreground = func() (int, error) { return p.PID(), nil }
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if gone {
			t.Error("latched own group accessed again")
		}
		gone = true
		return syscall.ESRCH
	}
	p.sendSignal = func(target int, _ syscall.Signal) error {
		if target == -p.PID() {
			t.Error("fallback signalled gone own group")
		}
		return nil
	}
	if err := p.Close(); err == nil {
		t.Fatal("failed scans confirmed empty")
	}
}

func TestCloseReapedFallbackDoesNotAuthorizeOwnGroup(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 80 * time.Millisecond
	close(p.childDone) // EOF is still pending; only deadline own cleanup may run.
	p.enumerate = func(int) ([]sessionProcess, error) { return nil, syscall.EPERM }
	p.foreground = func() (int, error) { return p.PID(), nil }
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if sig != 0 {
			t.Errorf("absent own group received %v", sig)
		}
		return syscall.ESRCH
	}
	p.sendSignal = func(target int, _ syscall.Signal) error {
		if target == -p.PID() {
			t.Error("foreground fallback authorized reaped own group")
		}
		return nil
	}
	if err := p.Close(); err == nil {
		t.Fatal("failed scans confirmed empty")
	}
}

func TestCloseProbeRefusalNeverAuthorizesOwnSignal(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 80 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if sig != 0 {
			t.Errorf("refused probe authorized %v", sig)
		}
		return syscall.EPERM
	}
	if err := p.Close(); err == nil {
		t.Fatal("refused probe became confirmed absence")
	}
}

func TestCloseProbeAbsenceOverridesEarlierSnapshot(t *testing.T) {
	p := fakeProcess(t)
	p.closeLimit = 60 * time.Millisecond
	close(p.childDone)
	close(p.readDone)
	p.enumerate = func(int) ([]sessionProcess, error) { return []sessionProcess{{102, 101}}, nil }
	p.ownGroupSignal = func(sig syscall.Signal) error {
		if sig != 0 {
			t.Error("own signal after absence")
		}
		return syscall.ESRCH
	}
	p.sendSignal = func(int, syscall.Signal) error { t.Error("earlier snapshot overrode own absence latch"); return nil }
	if err := p.Close(); err == nil {
		t.Fatal("persistent nonempty snapshot confirmed empty")
	}
}
