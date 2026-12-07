package term

import (
	"bytes"
	"context"
	"go/build"
	"os"
	"os/exec"
	"slices"
	"sync"
	"sync/atomic"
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

// The helper owns no shell or PTY: it exercises exactly the signal setup Start
// uses. A separate, non-orphaned process group lets default job-control signals
// stop it. Each signal must stop the helper both before and after setup.
func TestDefaultJobControlSignalsStayDefault(t *testing.T) {
	signals := []syscall.Signal{syscall.SIGTSTP, syscall.SIGTTIN, syscall.SIGTTOU}
	if os.Getenv("TERM_DEFAULT_SIGNAL_HELPER") == "1" {
		for phase := 0; phase < 2; phase++ {
			if phase == 1 {
				if err := defaultChildSignals(); err != nil {
					t.Fatal(err)
				}
			}
			for _, sig := range signals {
				if err := syscall.Kill(os.Getpid(), sig); err != nil {
					t.Fatal(err)
				}
			}
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDefaultJobControlSignalsStayDefault$", "-test.count=1", "-test.timeout=7s")
	cmd.Env = append(os.Environ(), "TERM_DEFAULT_SIGNAL_HELPER=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var reaped atomic.Bool
	var reapMu sync.Mutex
	cmd.Cancel = func() error {
		reapMu.Lock()
		defer reapMu.Unlock()
		if reaped.Load() {
			return os.ErrProcessDone
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	// Always kill and reap this exact helper group, including on a failed
	// assertion or when a mutant swallows a stop signal.
	t.Cleanup(func() {
		if !reaped.Load() {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		if !waited {
			_ = cmd.Wait()
		}
	})
	for phase := 0; phase < 2; phase++ {
		for _, sig := range signals {
			until := time.Now().Add(time.Second)
			for {
				var status syscall.WaitStatus
				// Cancel cannot race the Wait4-to-reaped transition and signal a
				// group whose PID has already been returned to the OS.
				reapMu.Lock()
				pid, err := syscall.Wait4(cmd.Process.Pid, &status, syscall.WUNTRACED|syscall.WNOHANG, nil)
				if pid != 0 && (status.Exited() || status.Signaled()) {
					reaped.Store(true)
				}
				reapMu.Unlock()
				if err != nil {
					t.Fatalf("phase %d waiting for %v: %v", phase, sig, err)
				}
				if pid != 0 {
					if !status.Stopped() || status.StopSignal() != sig {
						t.Fatalf("phase %d default %v did not stop helper: status=%v", phase, sig, status)
					}
					if err := syscall.Kill(cmd.Process.Pid, syscall.SIGCONT); err != nil {
						t.Fatal(err)
					}
					break
				}
				if time.Now().After(until) {
					t.Fatalf("phase %d default %v did not stop helper", phase, sig)
				}
				time.Sleep(time.Millisecond)
			}
		}
	}
	err := cmd.Wait()
	reaped.Store(true)
	waited = true
	if err != nil {
		t.Fatalf("default signal helper: %v\n%s", err, output.Bytes())
	}
}
