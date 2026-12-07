package term

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Register this immediately after a successful start, before any blocking
// operation. Even a body stuck in Close cannot prevent the emergency kill.
// The returned recorder is only for a Close result the test already validated;
// without a recorded result cleanup requires nil.
func guardProcess(t *testing.T, p *Process) func(error) {
	t.Helper()
	// Outlast the fixture's normal subprocess deadline and drain window, but
	// still fire before the test runner can panic without running cleanups.
	limit := 90 * time.Second
	if deadline, ok := t.Deadline(); ok && time.Until(deadline)-time.Second < limit {
		limit = time.Until(deadline) - time.Second
	}
	watchdog := time.AfterFunc(limit, func() { killOwnedProcess(p) })
	var accepted error
	t.Cleanup(func() {
		defer watchdog.Stop()
		cleanupProcess(t, p, accepted)
	})
	return func(err error) { accepted = err }
}

func TestGuardProcessCloseResult(t *testing.T) {
	if mode := os.Getenv("TERM_CLEANUP_HELPER"); mode != "" {
		forShells(t, func(t *testing.T, shell testShell) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			p, err := start(ctx, shell.command("printf ready; read value"), shell.options(t, 100*time.Millisecond), func(sid int) ([]sessionProcess, error) {
				group, err := syscall.Getpgid(sid)
				if err == syscall.ESRCH {
					return nil, nil
				}
				if err != nil {
					return nil, err
				}
				return []sessionProcess{{sid, group}}, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			acceptClose := guardProcess(t, p)
			if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
				t.Fatal(err)
			}
			if mode != "nil-strict" {
				// Refused enumeration cannot confirm completion, even after the shell
				// and reader exit. Close must legitimately reach its deadline.
				p.enumerate = func(int) ([]sessionProcess, error) { return nil, errors.New("synthetic refusal") }
			}
			first := closeProcess(p)
			if mode == "nil-strict" {
				if first != nil {
					t.Fatal(first)
				}
			} else if !errors.Is(first, context.DeadlineExceeded) {
				t.Fatalf("expected deadline: %v", first)
			}
			if repeated := closeProcess(p); repeated != first {
				t.Fatalf("repeated Close = %v; first = %v", repeated, first)
			}
			switch mode {
			case "deadline-accepted":
				acceptClose(first)
			case "deadline-wrong-result":
				acceptClose(errors.New("different result"))
			}
		})
		return // Registered guard cleanup runs after the validated Close.
	}
	for _, tc := range []struct {
		mode string
		pass bool
	}{
		{"deadline-accepted", true},
		{"nil-strict", true},
		{"deadline-strict", false},
		{"deadline-wrong-result", false},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestGuardProcessCloseResult$", "-test.count=1", "-test.timeout=4s")
			cmd.Env = append(os.Environ(), "TERM_CLEANUP_HELPER="+tc.mode)
			out, err := cmd.CombinedOutput()
			if ctx.Err() != nil || (err == nil) != tc.pass {
				t.Fatalf("cleanup helper: %v (want pass=%v)\n%s", err, tc.pass, out)
			}
			if !tc.pass && !strings.Contains(string(out), "close cleanup: context deadline exceeded") {
				t.Fatalf("helper failed without the expected cleanup assertion:\n%s", out)
			}
		})
	}
}

func killOwnedProcess(p *Process) {
	// Only the exact session group and shell PID started by this test.
	_ = syscall.Kill(-p.PID(), syscall.SIGKILL)
	select {
	case <-p.childDone:
	default:
		_ = syscall.Kill(p.PID(), syscall.SIGKILL)
	}
	_ = p.pair.Master.Close()
}

var errCloseGuardTimeout = errors.New("test close hang guard expired")

func closeProcess(p *Process) error {
	done := make(chan error, 1)
	go func() { done <- p.Close() }()
	select {
	case err := <-done:
		return err
	case <-time.After(p.closeLimit + 500*time.Millisecond):
		killOwnedProcess(p)
		return errCloseGuardTimeout
	}
}

func TestCloseGuardKillsWhenCloseHangs(t *testing.T) {
	forShells(t, func(t *testing.T, shell testShell) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		p, err := start(ctx, shell.command(`trap '' HUP TERM; printf ready; while :; do :; done`), shell.options(t, 50*time.Millisecond), func(int) ([]sessionProcess, error) { return nil, nil })
		if err != nil {
			t.Fatal(err)
		}
		watchdog := time.AfterFunc(2*time.Second, func() { killOwnedProcess(p) })
		t.Cleanup(func() {
			defer watchdog.Stop()
			killOwnedProcess(p)
			waitCtx, done := context.WithTimeout(context.Background(), time.Second)
			defer done()
			_ = p.Wait(waitCtx)
		})
		if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		defer close(release)
		p.enumerate = func(int) ([]sessionProcess, error) {
			<-release
			return nil, nil
		}
		if err := closeProcess(p); !errors.Is(err, errCloseGuardTimeout) || errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("stuck close guard: %v", err)
		}
		waitCtx, done := context.WithTimeout(context.Background(), time.Second)
		defer done()
		_ = p.Wait(waitCtx)
		if err := syscall.Kill(p.PID(), 0); err != syscall.ESRCH {
			t.Fatal("guard left its shell alive or unreaped")
		}
	})
}
