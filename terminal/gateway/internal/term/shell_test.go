package term

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

type testShell struct {
	name, path string
}

func forShells(t *testing.T, run func(*testing.T, testShell)) {
	t.Helper()
	for _, name := range []string{"sh", "dash", "bash", "zsh"} {
		t.Run(name, func(t *testing.T) {
			path := "/bin/sh"
			if name != "sh" {
				var err error
				path, err = exec.LookPath(name)
				if err != nil {
					t.Skipf("optional shell %s is not installed", name)
				}
			}
			run(t, testShell{name, path})
		})
	}
}

func (s testShell) command(script string, arguments ...string) []string {
	args := []string{s.path}
	if s.name == "zsh" {
		// Exercise a login shell, with personal startup files disabled. HOME and
		// ZDOTDIR also point to test-owned directories (including .zshenv).
		args = append(args, "-f", "-l")
		if strings.Contains(script, "set -m") {
			// zshbuiltins(1): full job control needs the top-level interactive
			// shell. Keep login mode; PID handoff uses a file, away from notices.
			args = append(args, "-i", "-m")
		}
	}
	args = append(args, "-c", script, "shell")
	return append(args, arguments...)
}

func (s testShell) options(t *testing.T, limit time.Duration) Options {
	t.Helper()
	dir := t.TempDir()
	return Options{Rows: 24, Cols: 80, CloseTimeout: limit,
		Env: append(os.Environ(), "HOME="+dir, "ZDOTDIR="+dir)}
}

func startTestShell(t *testing.T, shell testShell, script string, arguments ...string) *Process {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	p, err := startForTest(t, ctx, shell.command(script, arguments...), shell.options(t, time.Second))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestShellMatrixLoginMode(t *testing.T) {
	forShells(t, func(t *testing.T, shell testShell) {
		if shell.name != "zsh" {
			return
		}
		for _, mode := range []string{"login", "job-control"} {
			t.Run(mode, func(t *testing.T) {
				script := `[[ -o login ]] || exit 21; [[ ! -o rcs ]] || exit 22; exit 0`
				if mode == "job-control" {
					script = `set -m; [[ -o login && -o interactive && -o monitor ]] || exit 23; [[ ! -o rcs ]] || exit 22; exit 0`
				}
				p := startTestShell(t, shell, script)
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				if err := p.Wait(ctx); err != nil {
					t.Fatalf("zsh %s options: %v", mode, err)
				}
			})
		}
	})
}
