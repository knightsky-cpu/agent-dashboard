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
	dir := t.TempDir()
	script := filepath.Join(dir, "hop.sh")
	// The first fixture execs a shell successor in the same group. The second
	// re-enables bash job control in each successor, giving each fork a new group.
	body := "trap '' HUP TERM\nexec </dev/null >/dev/null 2>&1\n[ -f \"$1\" ] && exit 0\nprintf ready > \"$2\"\n/bin/sh \"$0\" \"$1\" \"$2\" &\nexit 0\n"
	shell := "/bin/sh"
	if newGroup {
		shell = "/bin/bash"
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
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			leader := `trap '' HUP TERM; "$1" "$2" "$3" "$4" & while [ ! -f "$4" ]; do :; done; printf ready; read value`
			if leaderDies {
				// Ordinary leader exits on HUP. Only the detached hopper
				// ignores it, exposing early completion after reap and EOF.
				leader = `"$1" "$2" "$3" "$4" & while [ ! -f "$4" ]; do :; done; printf ready; read value`
			}
			p, err := Start(ctx, []string{shell, "-c", leader, "shell", shell, script, stop, ready}, Options{Rows: 24, Cols: 80, CloseTimeout: 1200 * time.Millisecond})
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
				until := time.Now().Add(3 * time.Second)
				quiet := 0
				for quiet < 50 && time.Now().Before(until) {
					members, err := sessionProcesses(p.PID())
					if err != nil {
						cleanupErr = errors.Join(cleanupErr, fmt.Errorf("cleanup session scan: %w", err))
						break
					}
					if len(members) == 0 {
						quiet++
					} else {
						quiet = 0
					}
					groups := make(map[int]bool)
					for _, m := range members {
						if m.group > 1 {
							groups[m.group] = true
						}
					}
					for group := range groups {
						if err := syscall.Kill(-group, syscall.SIGKILL); err != nil && err != syscall.ESRCH {
							cleanupErr = errors.Join(cleanupErr, fmt.Errorf("cleanup group kill: %w", err))
						}
					}
					time.Sleep(2 * time.Millisecond)
				}
				if quiet < 50 {
					cleanupErr = errors.Join(cleanupErr, errors.New("hopper cleanup did not confirm 50 empty scans"))
				}
				// The Process waiter reaps the direct child; orphan successors are
				// reaped by their OS parent. Do not race that waiter with Wait4.
				select {
				case <-p.childDone:
				case <-time.After(time.Second):
					cleanupErr = errors.Join(cleanupErr, errors.New("hopper child was not reaped"))
				}
				return cleanupErr
			}
			// Join the watchdog before cleanup returns, so it cannot signal a
			// session after this subtest has finished or its temp files disappear.
			watchDone := make(chan error, 1)
			watchdog := time.AfterFunc(4*time.Second, func() { watchDone <- cleanup() })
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
			acceptClose := guardProcess(t, p)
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
			if err != nil && !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal(err)
			}
			acceptClose(err)
			waitCtx, done := context.WithTimeout(context.Background(), time.Second)
			defer done()
			_ = p.Wait(waitCtx)
			requireGone(t, p.PID())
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
	jobFile := filepath.Join(t.TempDir(), "job")
	cleanupJobFile(t, jobFile)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	p, err := Start(ctx, []string{"/bin/sh", "-c", `set -m; trap 'exit 0' HUP; (trap '' HUP TERM; printf ready > "$1"; exec sleep 30) </dev/null >/dev/null 2>&1 & printf '%s\n' "$!" > "$2"; while [ ! -f "$1" ]; do :; done; printf ready; read value`, "shell", filepath.Join(t.TempDir(), "ready"), jobFile}, Options{Rows: 24, Cols: 80, CloseTimeout: 1200 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	acceptClose := guardProcess(t, p)
	if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
		t.Fatal(err)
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
}
