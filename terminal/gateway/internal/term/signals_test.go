package term

import (
	"bytes"
	"context"
	"errors"
	"go/build"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestLinuxSignalQueryBuildSelection(t *testing.T) {
	for _, arch := range []string{"amd64", "arm64", "riscv64", "loong64", "ppc64le", "s390x", "386", "arm", "mips", "mipsle", "mips64", "mips64le", "ppc64"} {
		t.Run(arch, func(t *testing.T) {
			cfg := build.Default
			cfg.GOOS, cfg.GOARCH, cfg.CgoEnabled = "linux", arch, false
			pkg, err := cfg.ImportDir(".", 0)
			if err != nil {
				t.Fatal(err)
			}
			supported := slices.Contains([]string{"amd64", "arm64", "riscv64", "loong64", "ppc64le", "s390x"}, arch)
			if slices.Contains(pkg.GoFiles, "signals_linux.go") != supported || slices.Contains(pkg.GoFiles, "signals_unsupported_linux.go") == supported {
				t.Fatalf("unsafe Linux signal query selection for %s: %v", arch, pkg.GoFiles)
			}
		})
	}
}

// A separate helper owns each stop. The parent acknowledges a verified stop
// by killing and reaping that helper before starting the next one. This
// handshake has no resumption window for Go's forwarded stop signals.
func TestDefaultJobControlSignalsStayDefault(t *testing.T) {
	if mode := os.Getenv("TERM_DEFAULT_SIGNAL_HELPER"); mode != "" {
		parts := strings.Split(mode, ":")
		if len(parts) != 2 {
			t.Fatal("invalid helper mode")
		}
		sig, err := strconv.Atoi(parts[1])
		if err != nil {
			t.Fatal(err)
		}
		if parts[0] == "1" {
			if err := defaultChildSignals(); err != nil {
				t.Fatal(err)
			}
		}
		if err := syscall.Kill(os.Getpid(), syscall.Signal(sig)); err != nil {
			t.Fatal(err)
		}
		if _, err := io.ReadFull(os.Stdin, make([]byte, 1)); err != nil {
			t.Fatal(err)
		}
		return
	}
	for phase := 0; phase < 2; phase++ {
		for _, sig := range []syscall.Signal{syscall.SIGTSTP, syscall.SIGTTIN, syscall.SIGTTOU} {
			t.Run(strconv.Itoa(phase)+"/"+sig.String(), func(t *testing.T) {
				checkDefaultJobControlSignal(t, phase, sig)
			})
		}
	}
}

func checkDefaultJobControlSignal(t *testing.T, phase int, sig syscall.Signal) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDefaultJobControlSignalsStayDefault$", "-test.count=1", "-test.timeout=7s")
	cmd.Env = append(os.Environ(), "TERM_DEFAULT_SIGNAL_HELPER="+strconv.Itoa(phase)+":"+strconv.Itoa(int(sig)))
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var reapMu sync.Mutex
	reaped := false
	cmd.Cancel = func() error {
		reapMu.Lock()
		defer reapMu.Unlock()
		if reaped {
			return os.ErrProcessDone
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	// Wait4 is the only reaper. Set reaped under the cancellation mutex before
	// letting exec.Cmd.Wait collect its pipe goroutines and context watcher.
	poll := func() (int, syscall.WaitStatus, error) {
		reapMu.Lock()
		defer reapMu.Unlock()
		for {
			var status syscall.WaitStatus
			pid, err := syscall.Wait4(cmd.Process.Pid, &status, syscall.WUNTRACED|syscall.WNOHANG, nil)
			if err == syscall.EINTR {
				continue
			}
			if pid > 0 && (status.Exited() || status.Signaled()) {
				reaped = true
			}
			return pid, status, err
		}
	}
	waited := false
	t.Cleanup(func() {
		reapMu.Lock()
		if !reaped {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			for {
				var status syscall.WaitStatus
				_, err := syscall.Wait4(cmd.Process.Pid, &status, 0, nil)
				if err != syscall.EINTR {
					if err != nil && err != syscall.ECHILD {
						t.Errorf("helper cleanup reap: %v", err)
					}
					reaped = true
					break
				}
			}
		}
		reapMu.Unlock()
		if !waited {
			_ = cmd.Wait()
		}
	})
	until := time.Now().Add(time.Second)
	for {
		pid, status, err := poll()
		if err != nil {
			t.Fatalf("phase %d waiting for %v: %v", phase, sig, err)
		}
		if pid != 0 {
			if !status.Stopped() || status.StopSignal() != sig {
				t.Fatalf("phase %d default %v did not stop helper: status=%v", phase, sig, status)
			}
			if err := syscall.Kill(cmd.Process.Pid, syscall.SIGKILL); err != nil {
				t.Fatal(err)
			}
			break
		}
		if time.Now().After(until) {
			t.Fatalf("phase %d default %v did not stop helper", phase, sig)
		}
		time.Sleep(time.Millisecond)
	}
	until = time.Now().Add(time.Second)
	for {
		pid, status, err := poll()
		if err != nil {
			t.Fatal(err)
		}
		if pid > 0 {
			if !status.Signaled() || status.Signal() != syscall.SIGKILL {
				t.Fatalf("default signal helper status: %v", status)
			}
			break
		}
		if time.Now().After(until) {
			t.Fatal("helper did not reap after stop acknowledgement")
		}
		time.Sleep(time.Millisecond)
	}
	// Already reaped, so cancellation is now harmless even during Cmd.Wait.
	err = cmd.Wait()
	waited = true
	if err != nil && !errors.Is(err, syscall.ECHILD) {
		t.Fatalf("default signal helper: %v\n%s", err, output.Bytes())
	}
}
