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
	if _, err := sessionProcesses(-1); err != nil {
		t.Fatalf("session enumeration refused: %v", err)
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "hop.sh")
	// Each successor inherits the ignored dispositions before it is forked,
	// remains in the original group/session, and closes its tty descriptors.
	if err := os.WriteFile(script, []byte("trap '' HUP TERM\nexec </dev/null >/dev/null 2>&1\n/bin/sh \"$0\" &\nexit 0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for run := 0; run < 20; run++ {
		t.Run(strconv.Itoa(run), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			p, err := Start(ctx, []string{"/bin/sh", "-c", `trap '' HUP TERM; /bin/sh "$1" & printf ready; read value`, "shell", script}, Options{Rows: 24, Cols: 80, CloseTimeout: 1200 * time.Millisecond})
			if err != nil {
				t.Fatal(err)
			}
			// Register cleanup before even the readiness read. Repeated exact-group
			// kills handle a fork concurrent with the first kill, even on a hung Close.
			killGroup := func() {
				for i := 0; i < 200; i++ {
					if syscall.Kill(-p.PID(), 0) == syscall.ESRCH {
						break
					}
					_ = syscall.Kill(-p.PID(), syscall.SIGKILL)
					time.Sleep(2 * time.Millisecond)
				}
			}
			watchdog := time.AfterFunc(4*time.Second, killGroup)
			t.Cleanup(func() { watchdog.Stop(); killGroup() })
			acceptClose := guardProcess(t, p)
			if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
				t.Fatal(err)
			}
			// Give the hopper several fork/exit turns before the first close scan.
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
			requireGone(t, -p.PID())
			// Check live members repeatedly, not just a potentially empty single scan.
			for check := 0; check < 5; check++ {
				members, err := sessionProcesses(p.PID())
				if err != nil {
					t.Fatal(err)
				}
				if len(members) != 0 {
					t.Fatalf("hopper left %d live session members", len(members))
				}
				time.Sleep(20 * time.Millisecond)
			}
			t.Logf("Close result: %v", err)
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
