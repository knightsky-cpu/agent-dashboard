//go:build linux

package term

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The direct child is deliberately unreaped until the assertion, then Wait
// reaps it. No orphan or external zombie-reaping policy is needed.
func TestLeadRunLinuxZombieOwnGroupProbe(t *testing.T) {
	if os.Getenv("TERM_ZOMBIE_HELPER") == "1" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestLeadRunLinuxZombieOwnGroupProbe$")
	cmd.Env = append(os.Environ(), "TERM_ZOMBIE_HELPER=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	sid := cmd.Process.Pid
	until := time.Now().Add(time.Second)
	for {
		data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(sid), "stat"))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), ") Z ") {
			break
		}
		if time.Now().After(until) {
			t.Fatal("test-owned child did not become zombie")
		}
		time.Sleep(time.Millisecond)
	}
	if err := syscall.Kill(-sid, 0); err != nil {
		t.Fatalf("kernel did not retain zombie group: %v", err)
	}
	err := signalOwnGroup(sid, 0)
	if !errors.Is(err, errOwnGroupZombieOnly) {
		t.Fatalf("zombie-only own group not reported as zombie-only: %v", err)
	}
	if errors.Is(err, syscall.ESRCH) {
		t.Fatalf("zombie-only own group reported as kernel absence: %v", err)
	}
}
