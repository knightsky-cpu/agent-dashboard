package term

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Lead-run: refusal must fail loudly, never masquerade as an empty session.
func TestLeadRunSessionEnumeration(t *testing.T) {
	value, _, errno := syscall.Syscall(syscall.SYS_GETSID, uintptr(os.Getpid()), 0, 0)
	if errno != 0 {
		t.Fatal(errno)
	}
	sid := int(value)
	members, err := sessionProcesses(sid)
	if err != nil {
		t.Fatalf("session enumeration refused: %v", err)
	}
	group, err := syscall.Getpgid(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range members {
		if m.pid == os.Getpid() && m.group == group {
			return
		}
	}
	t.Fatal("enumeration omitted the current process")
}

func cleanupJobFile(t *testing.T, path string) {
	t.Helper()
	t.Cleanup(func() {
		data, err := os.ReadFile(path)
		if err != nil {
			return
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
		if err == nil && pid > 1 && syscall.Kill(pid, 0) == nil {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
}

func readJobPID(t *testing.T, p *Process) int {
	t.Helper()
	var line strings.Builder
	for line.Len() < 32 {
		one := make([]byte, 1)
		if _, err := io.ReadFull(p, one); err != nil {
			t.Fatal(err)
		}
		if one[0] == '\n' {
			break
		}
		line.WriteByte(one[0])
	}
	pid, err := strconv.Atoi(strings.TrimSpace(line.String()))
	if err != nil || pid <= 1 {
		t.Fatal("missing synthetic job PID")
	}
	t.Cleanup(func() {
		if syscall.Kill(pid, 0) == nil {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return pid
}
func requireGone(t *testing.T, pid int) {
	t.Helper()
	until := time.Now().Add(time.Second)
	for syscall.Kill(pid, 0) != syscall.ESRCH && time.Now().Before(until) {
		time.Sleep(5 * time.Millisecond)
	}
	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatalf("test-owned process survived Close: %v", err)
	}
}

func TestLeadRunCloseEverySessionGroup(t *testing.T) {
	// Enumeration is checked before starting jobs: no test may silently use the
	// production fallback when claiming the session-wide contract.
	if _, err := sessionProcesses(-1); err != nil {
		t.Fatalf("session enumeration refused: %v", err)
	}
	for _, shell := range []string{"sh", "dash", "bash"} {
		for _, mode := range []string{"plain", "ignore", "same-group"} {
			t.Run(shell+"/"+mode, func(t *testing.T) {
				path := "/bin/sh"
				if shell != "sh" {
					var err error
					path, err = exec.LookPath(shell)
					if err != nil {
						t.Skip("optional shell absent")
					}
				}
				setup := "set -m; "
				job := "exec sleep 30"
				if mode == "ignore" {
					job = "trap '' HUP TERM; exec sleep 30"
				}
				if mode == "same-group" {
					setup = ""
					job = "trap '' HUP; exec sleep 30"
				}
				jobFile := filepath.Join(t.TempDir(), "job")
				cleanupJobFile(t, jobFile)
				ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				defer cancel()
				p, err := Start(ctx, []string{path, "-c", setup + `(` + job + `) </dev/null >/dev/null 2>&1 & child=$!; printf '%s\n' "$child" > "$1"; printf '%s\n' "$child"; read value`, "shell", jobFile}, Options{Rows: 24, Cols: 80, CloseTimeout: 2 * time.Second})
				if err != nil {
					t.Fatal(err)
				}
				guardProcess(t, p)
				pid := readJobPID(t, p)
				// Ensure the child's ignore dispositions have been installed before HUP.
				time.Sleep(50 * time.Millisecond)
				done := make(chan error, 1)
				go func() { _, err := io.Copy(io.Discard, p); done <- err }()
				if err := closeProcess(p); err != nil {
					t.Fatal(err)
				}
				requireGone(t, pid)
				requireGone(t, p.PID())
				select {
				case <-done:
				case <-time.After(time.Second):
					t.Fatal("pending reader survived Close")
				}
				if _, err := p.pair.Master.Read(make([]byte, 1)); err == nil {
					t.Fatal("master open")
				}
			})
		}
	}
}

func TestLeadRunLinuxLingeringSlaveHolder(t *testing.T) {
	if !linuxPTYHoldsSlave {
		t.Skip("Darwin revokes the slave at session-leader exit")
	}
	if _, err := sessionProcesses(-1); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "tail")
	jobFile := filepath.Join(t.TempDir(), "job")
	cleanupJobFile(t, jobFile)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	// Ignore HUP before forking so the holder inherits SIG_IGN: otherwise the
	// kernel's controlling-tty hang-up at leader exit can beat its own trap.
	// Its 100 ms sleep has 900 ms of margin before the first TERM at 4 s / 4.
	p, err := Start(ctx, []string{"/bin/sh", "-c", `trap 'trap "" HUP; (sleep 0.1; printf late || exit 3; printf held > "$1") & printf "%s\n" "$!" > "$2"; exit 0' HUP; printf ready; read value`, "shell", marker, jobFile}, Options{Rows: 24, Cols: 80, CloseTimeout: 4 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	guardProcess(t, p)
	if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	if err := closeProcess(p); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "held" {
		t.Fatalf("post-reap tail missing: %q %v", data, err)
	}
}
