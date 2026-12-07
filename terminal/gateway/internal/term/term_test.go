package term

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func startShell(t *testing.T, script string) *Process {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	process, err := startForTest(t, ctx, []string{"/bin/sh", "-c", script}, Options{Rows: 24, Cols: 80, CloseTimeout: time.Second})
	if err != nil {
		t.Fatalf("start terminal: %v", err)
	}
	return process
}

// test -t proves isatty; /dev/tty separately checks controlling-terminal access.
func TestEnvironmentControllingTerminalAndIndependentReap(t *testing.T) {
	t.Setenv("TERM", "dumb")
	t.Setenv("COLORTERM", "")
	process := startShell(t, `(exec 3</dev/tty) || exit 8; test -t 0 && test -t 1 && test -t 2 || exit 7; printf '%s/%s' "$TERM" "$COLORTERM"`)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := process.Wait(ctx); err != nil {
		t.Fatalf("reap independently of consumer: %v", err)
	}
	if err := syscall.Kill(process.PID(), 0); err != syscall.ESRCH {
		t.Fatalf("child is still present after Wait: %v", err)
	}
	output, err := io.ReadAll(process)
	if err != nil || string(output) != "xterm-256color/truecolor" {
		t.Fatalf("output = %q, %v", output, err)
	}
}

func TestInvalidStart(t *testing.T) {
	for _, args := range [][]string{nil, {"/no-such-terminal-command"}} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		_, err := startForTest(t, ctx, args, Options{Rows: 24, Cols: 80})
		cancel()
		if err == nil {
			t.Fatalf("started invalid command %v", args)
		}
	}
}

func TestResizeReachesSlave(t *testing.T) {
	process := startShell(t, `stty -echo; printf ready; read value; stty size`)
	ready := make([]byte, 5)
	if _, err := io.ReadFull(process, ready); err != nil || string(ready) != "ready" {
		t.Fatalf("ready = %q, %v", ready, err)
	}
	if err := process.Resize(43, 119); err != nil {
		t.Fatal(err)
	}
	if _, err := process.Write([]byte("continue\n")); err != nil {
		t.Fatal(err)
	}
	output, err := io.ReadAll(process)
	if err != nil || strings.TrimSpace(string(output)) != "43 119" {
		t.Fatalf("size = %q, %v", output, err)
	}
}

func TestByteExactSplitUTF8(t *testing.T) {
	process := startShell(t, `stty raw -echo -opost; printf ready; dd bs=1 count=8 2>/dev/null`)
	ready := make([]byte, 5)
	if _, err := io.ReadFull(process, ready); err != nil || string(ready) != "ready" {
		t.Fatalf("ready = %q, %v", ready, err)
	}
	want := []byte{0, 13, 10, 0xf0, 0x9f, 0x98, 0x80, 0xff}
	for _, data := range [][]byte{want[:4], want[4:6], want[6:]} {
		if _, err := process.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	output, err := io.ReadAll(process)
	if err != nil || string(output) != string(want) {
		t.Fatalf("echo = %x, %v; want %x", output, err, want)
	}
}

type zeroCounter int64

func (count *zeroCounter) Write(data []byte) (int, error) {
	if !bytes.Equal(data, make([]byte, len(data))) {
		return 0, io.ErrUnexpectedEOF
	}
	*count += zeroCounter(len(data))
	return len(data), nil
}

// Catch lost tail bytes and an unbounded output queue with a streaming consumer.
func TestFloodCompleteBoundedMemoryAndCPU(t *testing.T) {
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	var usageBefore, usageAfter syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usageBefore); err != nil {
		t.Fatal(err)
	}
	process := startShell(t, `stty -opost; dd if=/dev/zero bs=65536 count=800 2>/dev/null`)
	var count zeroCounter
	buffer := make([]byte, 32768)
	peak := before.HeapAlloc
	for {
		n, err := process.Read(buffer)
		if _, writeErr := count.Write(buffer[:n]); writeErr != nil {
			t.Fatal("non-zero byte in synthetic flood")
		}
		var current runtime.MemStats
		runtime.ReadMemStats(&current)
		if current.HeapAlloc > peak {
			peak = current.HeapAlloc
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if count != 50*1024*1024 {
		t.Fatalf("flood bytes = %d", count)
	}
	if peak > before.HeapAlloc+24*1024*1024 {
		t.Fatal("retained flood memory exceeded the bounded streaming budget")
	}
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usageAfter); err != nil {
		t.Fatal(err)
	}
	cpuMicros := cpuTime(usageAfter) - cpuTime(usageBefore)
	if cpuMicros > 8*1000000 {
		t.Fatal("synthetic flood exceeded its CPU budget")
	}
}

func TestSlowConsumerBackpressure(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "complete")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	process, err := startForTest(t, ctx, []string{"/bin/sh", "-c", `stty -opost; dd if=/dev/zero bs=65536 count=64 2>/dev/null; printf done > "$1"`, "shell", marker}, Options{Rows: 24, Cols: 80, CloseTimeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("writer finished while the consumer was stalled")
	}
	count, err := io.Copy(io.Discard, process)
	if err != nil || count != 4*1024*1024 {
		t.Fatalf("drained bytes = %d, %v", count, err)
	}
	if err := process.Wait(ctx); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "done" {
		t.Fatalf("completion marker = %q, %v", data, err)
	}
}

func TestCloseDrainsBeforeMasterClose(t *testing.T) {
	closeDrainsForShells(t)
}

func closeDrainsForShells(t *testing.T) {
	t.Helper()
	for _, shell := range []string{"sh", "dash", "bash"} {
		t.Run(shell, func(t *testing.T) {
			path := "/bin/sh"
			if shell != "sh" {
				var err error
				path, err = exec.LookPath(shell)
				if err != nil {
					t.Skip("optional shell is not installed")
				}
			}
			closeDrainsBeforeMasterClose(t, path, 0)
		})
	}
}

// Keep concurrent shutdowns covered without depending on contention to cross
// TERM; TestCloseDrainOutlastsTermGrace crosses that boundary deterministically.
func TestCloseDrainsUnderParallelLoad(t *testing.T) {
	for lane := 0; lane < 10; lane++ {
		t.Run(strconv.Itoa(lane), func(t *testing.T) {
			t.Parallel()
			closeDrainsForShells(t)
		})
	}
}

// Cleanup success must not hide an explicit child failure in Wait.
func TestClosePreservesNonzeroChildExit(t *testing.T) {
	closeDrainsBeforeMasterClose(t, "/bin/sh", 7)
}

func TestCloseDrainOutlastsTermGrace(t *testing.T) {
	// A scheduled delay makes the writer cross the TERM boundary reliably,
	// instead of relying on machine load to expose the fixture's old race.
	closeDrainsWithDelay(t, "/bin/sh", 0, "2.2", 8*time.Second)
}

// The 1 MiB shutdown write is intentionally back-pressured. Under contention,
// completing it can exceed the old two-second KILL boundary even with TERM
// ignored. Allow six seconds before KILL; this is a fixture budget, not a
// promise that production Close waits until its deadline before escalating.
// The smaller phase/grace limits remain exercised by the dedicated seam tests.
const drainFixtureCloseTimeout = 12 * time.Second

func TestCloseDrainSlowDashWriter(t *testing.T) {
	shell, err := exec.LookPath("dash")
	if err != nil {
		t.Skip("optional shell is not installed")
	}
	// Model a shutdown writer descheduled beyond the old two-second KILL
	// boundary, without relying on a particular machine's current load.
	for lane := 0; lane < 10; lane++ {
		t.Run(strconv.Itoa(lane), func(t *testing.T) {
			t.Parallel()
			closeDrainsWithDelay(t, shell, 0, "2.2", drainFixtureCloseTimeout)
		})
	}
}

func closeDrainsBeforeMasterClose(t *testing.T, shell string, exitCode int) {
	t.Helper()
	closeDrainsWithDelay(t, shell, exitCode, "0", drainFixtureCloseTimeout)
}

func closeDrainsWithDelay(t *testing.T, shell string, exitCode int, delay string, closeLimit time.Duration) {
	t.Helper()
	marker := filepath.Join(t.TempDir(), "drained")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// A bare exit inherits the interrupted read's status in dash. Choose the
	// trap's status explicitly, and only mark success after the entire write.
	// Ignore TERM before forking the shutdown writer so it inherits SIG_IGN:
	// under load its 1 MiB write can exceed closeLimit/4. This fixture tests
	// drainage, not TERM escalation; KILL and the deadline still bound it.
	process, err := startForTest(t, ctx, []string{shell, "-c", `stty -opost; trap 'trap "" TERM; if [ "$3" != 0 ]; then sleep "$3"; fi; dd if=/dev/zero bs=65536 count=16 2>/dev/null || exit 9; printf drained > "$1" || exit 10; exit "$2"' HUP; printf ready; read value`, "shell", marker, strconv.Itoa(exitCode), delay}, Options{Rows: 24, Cols: 80, CloseTimeout: closeLimit})
	if err != nil {
		t.Fatal(err)
	}
	ready := make([]byte, 5)
	if _, err := io.ReadFull(process, ready); err != nil || string(ready) != "ready" {
		t.Fatalf("ready = %q, %v", ready, err)
	}
	started := time.Now()
	sendSignal := process.sendSignal
	process.sendSignal = func(group int, sig syscall.Signal) error {
		t.Logf("shutdown signal %v at %v", sig, time.Since(started))
		return sendSignal(group, sig)
	}
	if err := closeProcess(process); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "drained" {
		t.Fatalf("child could not finish its shutdown output: %q, %v; Wait: %v", data, err, process.Wait(ctx))
	}
	for range 2 {
		err := process.Wait(ctx)
		if exitCode == 0 {
			if err != nil {
				t.Fatalf("successful shutdown Wait: %v", err)
			}
		} else {
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) || exitErr.ExitCode() != exitCode {
				t.Fatalf("Wait = %v; want child exit %d", err, exitCode)
			}
		}
	}
	if err := syscall.Kill(process.PID(), 0); err != syscall.ESRCH {
		t.Fatal("child remains after close")
	}
	if _, err := io.Copy(io.Discard, process); err != nil {
		t.Fatalf("drain did not reach EOF: %v", err)
	}
	if _, err := process.pair.Master.Read(make([]byte, 1)); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("master remains open after drain: %v", err)
	}
}

func TestWaitPreservesNaturalNonzeroChildExit(t *testing.T) {
	process := startShell(t, `exit 7`)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for range 2 {
		var exitErr *exec.ExitError
		if err := process.Wait(ctx); !errors.As(err, &exitErr) || exitErr.ExitCode() != 7 {
			t.Fatalf("Wait = %v; want child exit 7", err)
		}
		if err := closeProcess(process); err != nil {
			t.Fatalf("cleanup of failed child: %v", err)
		}
	}
	if err := syscall.Kill(process.PID(), 0); err != syscall.ESRCH {
		t.Fatal("failed child remains after Wait")
	}
}

func TestCloseSignalsForegroundGroupAndReaps(t *testing.T) {
	process := startShell(t, `set -m; trap 'wait; exit' HUP TERM; (trap '' HUP; exec sleep 30) & child=$!; printf '%s\n' "$child"; fg >/dev/null`)
	var line []byte
	one := []byte{0}
	for len(line) < 32 {
		if _, err := io.ReadFull(process, one); err != nil {
			t.Fatal(err)
		}
		if one[0] == '\n' {
			break
		}
		line = append(line, one[0])
	}
	child, err := strconv.Atoi(strings.TrimSpace(string(line)))
	if err != nil {
		t.Fatalf("synthetic child identifier: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	process.enumerate = func(int) ([]sessionProcess, error) {
		// Force foreground fallback while the job is live; then model recovery
		// so the stricter completion rule can confirm two successful empty scans.
		select {
		case <-process.childDone:
		default:
			return nil, errors.New("fake enumeration refusal")
		}
		select {
		case <-process.readDone:
			return nil, nil
		default:
			return nil, errors.New("fake enumeration refusal")
		}
	}
	group, err := syscall.Getpgid(child)
	if err != nil || group == process.PID() {
		t.Fatal("test did not create a separate foreground process group")
	}
	until := time.Now().Add(time.Second)
	for {
		fg, _ := process.pair.ForegroundGroup()
		if fg == group {
			break
		}
		if time.Now().After(until) {
			t.Fatal("job never became foreground")
		}
		time.Sleep(time.Millisecond)
	}
	if err := closeProcess(process); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for syscall.Kill(child, 0) != syscall.ESRCH && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if err := syscall.Kill(child, 0); err != syscall.ESRCH {
		t.Fatal("foreground child remains after close")
	}
	if err := syscall.Kill(process.PID(), 0); err != syscall.ESRCH {
		t.Fatal("shell remains after close")
	}
}

func TestCloseEscalatesAndIsIdempotent(t *testing.T) {
	process := startShell(t, `trap '' HUP TERM; printf ready; while :; do :; done`)
	ready := make([]byte, 5)
	if _, err := io.ReadFull(process, ready); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if err := closeProcess(process); err != nil {
		t.Fatal(err)
	}
	var exitErr *exec.ExitError
	waitCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := process.Wait(waitCtx); !errors.As(err, &exitErr) || !exitErr.ProcessState.Sys().(syscall.WaitStatus).Signaled() {
		t.Fatalf("forced Wait: %v", err)
	}
	if time.Since(started) > 2*time.Second {
		t.Fatal("close exceeded its time limit")
	}
	if err := closeProcess(process); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(process.PID(), 0); err != syscall.ESRCH {
		t.Fatal("unreaped shell after forced close")
	}
}

func cleanupProcess(t *testing.T, p *Process, accepted ...error) {
	t.Helper()
	var expected error
	if len(accepted) != 0 {
		expected = accepted[0]
	}
	err := closeProcess(p)
	// This kill is reached even when bounded Close returns on timeout.
	killOwnedProcess(p)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = p.Wait(ctx)
	if err := syscall.Kill(p.PID(), 0); err != syscall.ESRCH {
		t.Errorf("cleanup left the test-owned shell alive or unreaped: %v", err)
	}
	// Close stores its first result. Only an explicitly validated result may
	// replace the default nil expectation; unrelated cleanup failures still fail.
	if err != expected {
		t.Errorf("close cleanup: %v", err)
	}
}

func TestInheritedIgnoredSignals(t *testing.T) {
	if os.Getenv("TERM_SIGNAL_HELPER") == "1" {
		closeDrainsBeforeMasterClose(t, "/bin/sh", 0)
		p := startShell(t, `trap 'exit 17' INT; printf ready; read value`)
		if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
			t.Fatal(err)
		}
		_ = syscall.Kill(p.PID(), syscall.SIGINT)
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var exit *exec.ExitError
		if err := p.Wait(ctx); !errors.As(err, &exit) || exit.ExitCode() != 17 {
			t.Fatalf("child INT default: %v", err)
		}
		for _, name := range []string{"TSTP", "TTIN", "TTOU"} {
			child := startShell(t, "trap 'exit 19' "+name+"; kill -s "+name+" $$; exit 20")
			waitCtx, done := context.WithTimeout(context.Background(), time.Second)
			var status *exec.ExitError
			err := child.Wait(waitCtx)
			done()
			if !errors.As(err, &status) || status.ExitCode() != 19 {
				t.Fatalf("child %s still inherited ignore: %v", name, err)
			}
		}
		// Originally ignored signals must remain harmless to the gateway.
		for _, sig := range []syscall.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGTSTP, syscall.SIGTTIN, syscall.SIGTTOU} {
			_ = syscall.Kill(os.Getpid(), sig)
		}
		time.Sleep(10 * time.Millisecond)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `trap '' HUP INT TSTP TTIN TTOU; exec "$0" -test.run '^TestInheritedIgnoredSignals$' -test.count=1 -test.timeout=12s`, os.Args[0])
	cmd.Env = append(os.Environ(), "TERM_SIGNAL_HELPER=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ignored-signal helper: %v\n%s", err, out)
	}
}

func TestStartContextPreservesExit(t *testing.T) {
	for _, trigger := range []string{"cancel", "deadline"} {
		for _, code := range []int{0, 7} {
			t.Run(trigger+strconv.Itoa(code), func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
				defer cancel()
				p, err := startForTest(t, ctx, []string{"/bin/sh", "-c", `trap 'exit "$1"' HUP; printf ready; read value`, "shell", strconv.Itoa(code)}, Options{Rows: 24, Cols: 80})
				if err != nil {
					t.Fatal(err)
				}
				if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
					t.Fatal(err)
				}
				if trigger == "cancel" {
					cancel()
				}
				waitCtx, done := context.WithTimeout(context.Background(), 3*time.Second)
				defer done()
				err = p.Wait(waitCtx)
				if code == 0 {
					if err != nil {
						t.Fatalf("real successful exit: %v", err)
					}
				} else {
					var exit *exec.ExitError
					if !errors.As(err, &exit) || exit.ExitCode() != code {
						t.Fatalf("real nonzero exit: %v", err)
					}
				}
			})
		}
	}
}

// Fake enumeration only inspects the exact child this test started. Real
// process-table enumeration tests are explicitly lead-run in this sandbox.
func startForTest(t *testing.T, ctx context.Context, args []string, options Options) (*Process, error) {
	p, err := start(ctx, args, options, func(sid int) ([]sessionProcess, error) {
		group, err := syscall.Getpgid(sid)
		if err == syscall.ESRCH {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		return []sessionProcess{{sid, group}}, nil
	})
	if err == nil {
		guardProcess(t, p)
	}
	return p, err
}

func cpuTime(r syscall.Rusage) int64 {
	return (int64(r.Utime.Sec)+int64(r.Stime.Sec))*1000000 + int64(r.Utime.Usec) + int64(r.Stime.Usec)
}
