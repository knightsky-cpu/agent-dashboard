//go:build linux

package term

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const th2HelperEnv = "TH2_SUBREAPER_HELPER"

// th2HelperSid is the helper's own session id, set once Start has succeeded.
var th2HelperSid int

// TH2: on Linux a hopper that forks and then exits leaves its successor
// invisible to a /proc scan taken in between. This test keeps every exited
// hopper as an unreaped zombie (the helper is a child subreaper that never
// reaps), so the zombie-only probe and the race window are always open. Before
// the fix Close latched "group gone" from the zombie-only probe and never
// killed the live successor; after it Close sends its own KILL first.
//
// The helper is this test binary re-executed. PR_SET_CHILD_SUBREAPER is set
// only inside the helper, never in the test binary that runs the other tests.
func TestTH2LinuxSubreaperZombieHopperClose(t *testing.T) {
	if os.Getenv(th2HelperEnv) == "1" {
		// A dead parent must not kill the helper mid-cleanup.
		signal.Ignore(syscall.SIGPIPE)
		th2SubreaperHelper(t)
		return
	}
	dir := t.TempDir()
	stop := filepath.Join(dir, "stop")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	// Registered before the main cleanup: cleanups run last-in, first-out, so
	// the helper's context is cancelled only after that cleanup has stopped the
	// hopper, closed stdin and waited for the helper. A defer would cancel
	// first and make exec SIGKILL the helper.
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestTH2LinuxSubreaperZombieHopperClose$")
	cmd.Env = append(os.Environ(), th2HelperEnv+"=1", "TH2_DIR="+dir, "TH2_STOP="+stop)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var sid atomic.Int64
	// Whatever the outcome: stop the hopper, kill the helper's session by fresh
	// scans of exactly that session, release the helper so it reaps and exits,
	// and kill it by exact pid only if it does not.
	t.Cleanup(func() {
		if err := os.WriteFile(stop, nil, 0600); err != nil {
			t.Errorf("stop hopper: %v", err)
		}
		if id := int(sid.Load()); id > 0 {
			refused, err := cleanupSessionGroups(id, sessionProcesses, syscall.Kill, t.Logf, time.Now().Add(5*time.Second))
			t.Logf("cleanup group EPERM observations: %d", refused)
			if err != nil {
				t.Error(err)
			}
		}
		_ = stdin.Close()
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("helper exit: %v", err)
			}
		case <-time.After(15 * time.Second):
			_ = cmd.Process.Kill()
			<-done
			t.Error("helper did not exit after cleanup")
		}
	})
	lines := make(chan string, 16)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			if line, ok := strings.CutPrefix(scanner.Text(), "TH2 "); ok {
				lines <- line
			}
		}
		close(lines)
	}()
	deadline := time.After(45 * time.Second)
	for {
		select {
		case line, ok := <-lines:
			if !ok {
				t.Fatal("helper ended without a result")
			}
			switch {
			case strings.HasPrefix(line, "sid "):
				id, err := strconv.Atoi(strings.TrimPrefix(line, "sid "))
				if err != nil {
					t.Fatalf("bad session line %q", line)
				}
				sid.Store(int64(id))
			case strings.HasPrefix(line, "info "):
				t.Log(strings.TrimPrefix(line, "info "))
			case line == "ok":
				return
			case strings.HasPrefix(line, "fail "):
				t.Fatal(strings.TrimPrefix(line, "fail "))
			}
		case <-deadline:
			t.Fatal("helper trial did not finish")
		}
	}
}

func th2SubreaperHelper(t *testing.T) {
	// Report the verdict and wait for the parent to finish its cleanup before
	// reaping every adopted zombie and exiting.
	fail := func(format string, args ...any) {
		fmt.Printf("TH2 fail %s\n", fmt.Sprintf(format, args...))
		th2HelperFinish()
	}
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, 36, 1, 0); errno != 0 {
		fail("PR_SET_CHILD_SUBREAPER: %v", errno)
		return
	}
	dir, stop := os.Getenv("TH2_DIR"), os.Getenv("TH2_STOP")
	script, ready := filepath.Join(dir, "hop.sh"), filepath.Join(dir, "ready")
	body := `trap '' HUP TERM
exec </dev/null >/dev/null 2>&1
[ -f "$1" ] && exit 0
printf ready > "$2"
"$3" "$0" "$1" "$2" "$3" &
exit 0
`
	if err := os.WriteFile(script, []byte(body), 0600); err != nil {
		fail("write script: %v", err)
		return
	}
	// The leader exits on HUP; only the successors ignore it.
	leader := `"$1" "$2" "$3" "$4" "$1" & while [ ! -f "$4" ]; do :; done; printf ready; read value`
	const limit = 4 * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	p, err := Start(ctx, []string{"/bin/sh", "-c", leader, "shell", "/bin/sh", script, stop, ready},
		Options{Rows: 24, Cols: 80, CloseTimeout: limit, Env: append(os.Environ(), "HOME="+dir)})
	if err != nil {
		fail("start: %v", err)
		return
	}
	th2HelperSid = p.PID()
	fmt.Printf("TH2 sid %d\n", p.PID())
	if _, err := io.ReadFull(p, make([]byte, 5)); err != nil {
		fail("ready: %v", err)
		return
	}
	time.Sleep(50 * time.Millisecond)
	started := time.Now()
	closeErr := closeProcess(p)
	elapsed := time.Since(started)
	fmt.Printf("TH2 info Close err=%v elapsed=%v zombies=%d\n", closeErr, elapsed, th2ChildZombies())
	waitCtx, done := context.WithTimeout(context.Background(), time.Second)
	defer done()
	_ = p.Wait(waitCtx)
	switch {
	case closeErr != nil:
		fail("strict trial Close returned %v", closeErr)
		return
	case elapsed < limit/2:
		fail("Close returned nil at %v, before its own-group KILL step at %v: a HUP- and TERM-ignoring member cannot be gone yet", elapsed, limit/2)
		return
	case elapsed > limit+500*time.Millisecond:
		fail("Close exceeded limit plus slack: %v", elapsed)
		return
	}
	// Liveness probe the /proc listing race cannot hide: every hop rewrites
	// the ready file, so a hopper alive after Close brings it back.
	_ = os.Remove(ready)
	time.Sleep(500 * time.Millisecond)
	if _, statErr := os.Stat(ready); statErr == nil {
		fail("a hopper survived Close: it wrote the ready file after Close returned")
		return
	}
	// Accept only a stable absence: ESRCH at once, or the zombie-only sentinel
	// on 3 consecutive probes. A nil result, or a sentinel run broken by nil,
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
		fail("strict trial left group present: %v", groupErr)
		return
	}
	for check := 0; check < 50; check++ {
		members, err := sessionProcesses(p.PID())
		if err != nil {
			fail("later session scan %d: %v", check, err)
			return
		}
		if len(members) != 0 {
			fail("hopper survived in later scan %d: members=%d", check, len(members))
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	fmt.Println("TH2 ok")
	th2HelperFinish()
}

// th2HelperFinish blocks until the parent closes stdin, then reaps every
// adopted child that has exited, so no zombie outlives the helper's cleanup.
func th2HelperFinish() {
	_, _ = io.Copy(io.Discard, os.Stdin)
	// Clean up on its own too, so a dead parent cannot leave a hopper running:
	// stop the hopper, then kill the helper's own session, bounded.
	if stop := os.Getenv("TH2_STOP"); stop != "" {
		_ = os.WriteFile(stop, nil, 0600)
	}
	if th2HelperSid > 0 {
		_, _ = cleanupSessionGroups(th2HelperSid, sessionProcesses, syscall.Kill, func(string, ...any) {}, time.Now().Add(5*time.Second))
	}
	for round := 0; round < 5; round++ {
		for {
			var status syscall.WaitStatus
			pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
			if pid <= 0 || err != nil {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// th2ChildZombies counts this process's unreaped zombie children from /proc.
func th2ChildZombies() int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return -1
	}
	self, count := os.Getpid(), 0
	for _, entry := range entries {
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
		if err != nil {
			continue
		}
		stat := string(data)
		fields := strings.Fields(stat[strings.LastIndex(stat, ") ")+2:])
		if len(fields) > 1 && fields[0] == "Z" && fields[1] == strconv.Itoa(self) {
			count++
		}
	}
	return count
}
