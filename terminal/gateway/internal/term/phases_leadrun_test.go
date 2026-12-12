package term

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

// Real enumeration is deliberately checked before any shell is started. A
// sandbox refusal fails loudly; the lead runs these tests on both platforms.
func TestLeadRunCloseHopperTwentyTimes(t *testing.T) {
	runHopperTwentyTimes(t, false)
}

func TestLeadRunCloseGroupHopperTwentyTimes(t *testing.T) {
	runHopperTwentyTimes(t, true)
}

func TestLeadRunCloseParallelSameGroupLeaderDiesOnHUP(t *testing.T) {
	if _, err := sessionProcesses(-1); err != nil {
		t.Fatalf("session enumeration refused: %v", err)
	}
	for lane := 0; lane < 10; lane++ {
		t.Run(strconv.Itoa(lane), func(t *testing.T) {
			t.Parallel()
			runHopperTrials(t, false, true, 40)
		})
	}
}

func runHopperTwentyTimes(t *testing.T, newGroup bool) {
	runHopperTrials(t, newGroup, false, 20)
}

func runHopperTrials(t *testing.T, newGroup, leaderDies bool, runs int) {
	t.Helper()
	if _, err := sessionProcesses(-1); err != nil {
		t.Fatalf("session enumeration refused: %v", err)
	}
	forShells(t, func(t *testing.T, shell testShell) {
		runShellHopperTrials(t, shell, newGroup, leaderDies, runs)
	})
}

func runShellHopperTrials(t *testing.T, shell testShell, newGroup, leaderDies bool, runs int) {
	t.Helper()
	dir := t.TempDir()
	script := filepath.Join(dir, "hop.sh")
	// The first fixture execs a shell successor in the same group. The second
	// re-enables job control in each successor, giving each fork a new group.
	successor := `"$3"`
	if shell.name == "zsh" {
		successor += " -f -l"
	}
	body := `trap '' HUP TERM
exec </dev/null >/dev/null 2>&1
[ -f "$1" ] && exit 0
printf ready > "$2"
` + successor + ` "$0" "$1" "$2" "$3" &
exit 0
`
	if newGroup {
		body = `trap '' HUP TERM
exec </dev/null >/dev/null 2>&1
cycle() {
  [ -f "$1" ] && return
  printf ready > "$2"
  set -m
  cycle "$1" "$2" &
  exit 0
}
cycle "$1" "$2"
`
	}
	if err := os.WriteFile(script, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	survivorRuns := 0
	for run := 0; run < runs; run++ {
		t.Run(strconv.Itoa(run), func(t *testing.T) {
			stop := filepath.Join(t.TempDir(), "stop")
			ready := filepath.Join(t.TempDir(), "ready")
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()
			launch := `"$1"`
			if shell.name == "zsh" {
				launch += " -f -l"
				if newGroup {
					launch += " -m"
				}
			}
			launch += ` "$2" "$3" "$4" "$1"`
			leader := `trap '' HUP TERM; ` + launch + ` & while [ ! -f "$4" ]; do :; done; printf ready; read value`
			if leaderDies {
				// Ordinary leader exits on HUP. Only the detached hopper
				// ignores it, exposing early completion after reap and EOF.
				leader = launch + ` & while [ ! -f "$4" ]; do :; done; printf ready; read value`
			}
			p, err := Start(ctx, shell.command(leader, shell.path, script, stop, ready), shell.options(t, 1200*time.Millisecond))
			if err != nil {
				t.Fatal(err)
			}
			// Stop successors even when a scan misses a fork. Signal only exact
			// groups found by fresh scans of this test's session, never old groups.
			cleanup := func() error {
				var cleanupErr error
				if err := os.WriteFile(stop, nil, 0600); err != nil {
					cleanupErr = fmt.Errorf("stop hopper: %w", err)
				}
				refused, err := cleanupSessionGroups(p.PID(), sessionProcesses, syscall.Kill, t.Logf, time.Now().Add(3*time.Second))
				cleanupErr = errors.Join(cleanupErr, err)
				t.Logf("cleanup group EPERM observations: %d", refused)
				// The Process waiter reaps the direct child; orphan successors are
				// reaped by their OS parent. Do not race that waiter with Wait4.
				select {
				case <-p.childDone:
				case <-time.After(time.Second):
					cleanupErr = errors.Join(cleanupErr, errors.New("hopper child was not reaped"))
				}
				return cleanupErr
			}
			guardHopperTrial(t, cleanup, 90*time.Second)
			// The joined, failing hopper watchdog owns emergency cleanup. Do not
			// add guardProcess's silent watchdog: it could kill a hopper during
			// verification when the test runner's global deadline is near.
			var acceptedClose error
			t.Cleanup(func() { cleanupProcess(t, p, acceptedClose) })
			if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
				t.Fatal(err)
			}
			time.Sleep(50 * time.Millisecond)
			closeStarted := time.Now()
			err = closeProcess(p)
			elapsed := time.Since(closeStarted)
			if elapsed > p.closeLimit+500*time.Millisecond {
				t.Fatalf("Close exceeded limit plus scheduling slack: %v", elapsed)
			}
			if validation := hopperCloseResult(newGroup, err); validation != nil {
				t.Fatal(validation)
			}
			acceptedClose = err
			waitCtx, done := context.WithTimeout(context.Background(), time.Second)
			defer done()
			_ = p.Wait(waitCtx)
			requireGone(t, p.PID())
			if !newGroup {
				// Atomic group probe (with Linux zombie handling), in addition to
				// later non-atomic session scans. No cleanup has run at this point.
				// After Close every member has been killed. On Linux an unreaped
				// orphan zombie may still hold the group: the probe then reports
				// ESRCH or errOwnGroupZombieOnly (waiting on init). Retry briefly
				// and fail only if a nil result (a live member) persists.
				// Only a stable absence passes: ESRCH at once, or the sentinel on 3
				// consecutive probes. A nil result, or a sentinel run broken by nil,
				// keeps retrying within the window.
				var groupErr error
				sentinels, stable := 0, false
				for retry := time.Now().Add(200 * time.Millisecond); ; time.Sleep(2 * time.Millisecond) {
					groupErr = signalOwnGroup(p.PID(), 0)
					if errors.Is(groupErr, syscall.ESRCH) {
						stable = true
						break
					}
					if errors.Is(groupErr, errOwnGroupZombieOnly) {
						sentinels++
						if sentinels >= 3 {
							stable = true
							break
						}
					} else {
						sentinels = 0
					}
					if !time.Now().Before(retry) {
						break
					}
				}
				if !stable {
					t.Fatalf("strict same-group trial left group present: %v", groupErr)
				}
			}
			survived := false
			for check := 0; check < 50; check++ {
				members, scanErr := sessionProcesses(p.PID())
				if scanErr != nil {
					t.Fatalf("later session scan %d: %v", check, scanErr)
				}
				if len(members) != 0 {
					if !newGroup {
						t.Fatalf("hopper survived in later scan %d: members=%d", check, len(members))
					}
					survived = true
				}
				time.Sleep(2 * time.Millisecond)
			}
			if survived {
				survivorRuns++
			}
			t.Logf("Close result: %v; elapsed: %v; live member in 50 later scans: %t", err, elapsed, survived)
		})
	}
	if newGroup {
		// Owner accepts best-effort cleanup without kernel containment. A live
		// member is an observation here; registered cleanup must still remove it.
		t.Logf("group hopper: %d of %d runs left a live member after Close", survivorRuns, runs)
	}
}

func TestLeadRunCloseSlowEnumerationPreservesPhases(t *testing.T) {
	if _, err := sessionProcesses(-1); err != nil {
		t.Fatalf("session enumeration refused: %v", err)
	}
	forShells(t, func(t *testing.T, shell testShell) {
		jobFile := filepath.Join(t.TempDir(), "job")
		readyFile := filepath.Join(t.TempDir(), "ready")
		cleanupJobFile(t, jobFile)
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		p, err := Start(ctx, shell.command(`set -m; trap 'exit 0' HUP; (trap '' HUP TERM; printf ready > "$1"; exec sleep 30) </dev/null >/dev/null 2>&1 & printf '%s\n' "$!" > "$2"; while [ ! -f "$1" ]; do :; done; printf ready; read value`, readyFile, jobFile), shell.options(t, 1200*time.Millisecond))
		if err != nil {
			t.Fatal(err)
		}
		acceptClose := guardProcess(t, p)
		// Interactive zsh can publish a job notice before the ready bytes.
		// Wait for the child's marker so HUP cannot beat its ignored signals.
		until := time.Now().Add(2 * time.Second)
		for {
			data, err := os.ReadFile(readyFile)
			if err == nil && string(data) == "ready" {
				break
			}
			if err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if time.Now().After(until) {
				t.Fatal("background job did not become ready")
			}
			time.Sleep(time.Millisecond)
		}
		p.enumerate = func(sid int) ([]sessionProcess, error) {
			time.Sleep(60 * time.Millisecond)
			return sessionProcesses(sid)
		}
		var sawTERM bool
		var hupEnd, termEnd time.Time
		p.sendSignal = func(group int, sig syscall.Signal) error {
			now := time.Now()
			switch sig {
			case syscall.SIGHUP:
				hupEnd = now
			case syscall.SIGTERM:
				if !sawTERM && now.Sub(hupEnd) < 75*time.Millisecond {
					t.Error("missing HUP grace")
				}
				sawTERM = true
				termEnd = now
			case syscall.SIGKILL:
				if !sawTERM {
					t.Error("KILL skipped TERM with available budget")
				}
				if now.Sub(termEnd) < 75*time.Millisecond {
					t.Error("missing TERM grace")
				}
			}
			return syscall.Kill(group, sig)
		}
		err = closeProcess(p)
		if err != nil && !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		acceptClose(err)
		if !sawTERM {
			t.Fatal("slow scans starved TERM")
		}
		members, scanErr := sessionProcesses(p.PID())
		if scanErr != nil || len(members) != 0 {
			t.Fatalf("session not ended: members=%d err=%v", len(members), scanErr)
		}
	})
}

// Keep the accepted changing-group deadline separate from the strict contract.
func hopperCloseResult(newGroup bool, err error) error {
	if err != nil && !(newGroup && errors.Is(err, context.DeadlineExceeded)) {
		return err
	}
	return nil
}

func TestStrictHopperRejectsDeadline(t *testing.T) {
	if err := hopperCloseResult(false, context.DeadlineExceeded); err == nil {
		t.Fatal("strict same-group trial accepted DeadlineExceeded")
	}
	if err := hopperCloseResult(false, errCloseGuardTimeout); err == nil {
		t.Fatal("strict trial accepted hang guard")
	}
	if err := hopperCloseResult(true, context.DeadlineExceeded); err != nil {
		t.Fatalf("measurement rejected accepted deadline: %v", err)
	}
	if err := hopperCloseResult(false, nil); err != nil {
		t.Fatal(err)
	}
}

// Outlast the 60 s trial context. If the safety timer ever intervenes, fail
// the trial so cleanup cannot manufacture a successful survivor assertion.
func guardHopperTrial(t *testing.T, cleanup func() error, limit time.Duration) {
	t.Helper()
	if deadline, ok := t.Deadline(); ok && time.Until(deadline)-time.Second < limit {
		limit = time.Until(deadline) - time.Second
	}
	watchDone := make(chan error, 1)
	watchdog := time.AfterFunc(limit, func() {
		t.Error("hopper watchdog interrupted an unfinished trial")
		watchDone <- cleanup()
	})
	t.Cleanup(func() {
		if !watchdog.Stop() {
			if err := <-watchDone; err != nil {
				t.Error(err)
			}
		}
		if err := cleanup(); err != nil {
			t.Error(err)
		}
	})
}
