package term

import (
	"context"
	"errors"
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

func runHopperTwentyTimes(t *testing.T, newGroup bool) {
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
	for run := 0; run < 20; run++ {
		t.Run(strconv.Itoa(run), func(t *testing.T) {
			stop := filepath.Join(t.TempDir(), "stop")
			ready := filepath.Join(t.TempDir(), "ready")
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			p, err := Start(ctx, []string{shell, "-c", `trap '' HUP TERM; "$1" "$2" "$3" "$4" & while [ ! -f "$4" ]; do :; done; printf ready; read value`, "shell", shell, script, stop, ready}, Options{Rows: 24, Cols: 80, CloseTimeout: 1200 * time.Millisecond})
			if err != nil {
				t.Fatal(err)
			}
			// Stop successors even when a scan misses a fork. Every signal below is
			// restricted to a PID or group in a fresh scan of this test's session.
			cleanup := func() {
				_ = os.WriteFile(stop, nil, 0600)
				until := time.Now().Add(3 * time.Second)
				quiet := 0
				for quiet < 50 && time.Now().Before(until) {
					members, err := sessionProcesses(p.PID())
					if err != nil {
						return
					}
					if len(members) == 0 {
						quiet++
					} else {
						quiet = 0
					}
					for _, m := range members {
						if m.group > 1 {
							_ = syscall.Kill(-m.group, syscall.SIGKILL)
						}
						_ = syscall.Kill(m.pid, syscall.SIGKILL)
					}
					time.Sleep(2 * time.Millisecond)
				}
			}
			// Join the watchdog before cleanup returns, so it cannot signal a
			// session after this subtest has finished or its temp files disappear.
			watchDone := make(chan struct{})
			watchdog := time.AfterFunc(4*time.Second, func() { defer close(watchDone); cleanup() })
			t.Cleanup(func() {
				if !watchdog.Stop() {
					<-watchDone
				}
				cleanup()
			})
			acceptClose := guardProcess(t, p)
			if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
				t.Fatal(err)
			}
			time.Sleep(50 * time.Millisecond)
			err = closeProcess(p)
			if err != nil && !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal(err)
			}
			acceptClose(err)
			waitCtx, done := context.WithTimeout(context.Background(), time.Second)
			defer done()
			_ = p.Wait(waitCtx)
			requireGone(t, p.PID())
			for check := 0; check < 50; check++ {
				members, scanErr := sessionProcesses(p.PID())
				if scanErr != nil || len(members) != 0 {
					t.Fatalf("hopper survived in later scan %d: members=%d err=%v", check, len(members), scanErr)
				}
				time.Sleep(2 * time.Millisecond)
			}
			t.Logf("Close result: %v; 50 later scans empty", err)
		})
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
