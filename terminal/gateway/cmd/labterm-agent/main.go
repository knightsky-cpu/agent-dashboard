// Command labterm-agent runs a lab machine's terminal shells for the hub's
// gateway (docs/briefs/t4-agents.md, Phase A). It only dials out; it never
// listens on any port.
//
//	labterm-agent enroll --hub https://NAME:8443 --machine NAME [--state-dir DIR]
//	labterm-agent run    --hub https://NAME:8443 --machine NAME [--state-dir DIR]
//	labterm-agent repin  [--state-dir DIR]
//
// repin forgets the owner keys the agent pinned (owner.json), so its next
// connection to the hub pins them again (Phase B).
//
// enroll reads the hub's one-time code from stdin, never from the command line.
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"agentdashboard/terminal/gateway/internal/agent"
	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/shells"
)

// Test seams: the HTTP client (nil means the agent's default) and tmux lookup.
var (
	httpClient = func() *http.Client { return nil }
	lookTmux   = exec.LookPath
)

type options struct{ hub, machine, stateDir string }

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	code := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 || (args[0] != "enroll" && args[0] != "run" && args[0] != "repin") {
		fmt.Fprintln(stderr, "usage: labterm-agent enroll|run --hub https://NAME:PORT --machine NAME [--state-dir DIR] | repin [--state-dir DIR]")
		return 2
	}
	if args[0] == "repin" {
		dir, err := parseRepin(args[1:])
		if err != nil {
			fmt.Fprintln(stderr, "labterm-agent:", err)
			return 2
		}
		if err := agent.Repin(dir); err != nil {
			fmt.Fprintln(stderr, "labterm-agent:", err)
			return 1
		}
		fmt.Fprintln(stdout, "owner keys forgotten: the next connection to the hub pins them again")
		return 0
	}
	o, err := parse(args[1:])
	if err != nil {
		fmt.Fprintln(stderr, "labterm-agent:", err)
		return 2
	}
	if args[0] == "enroll" {
		err = enroll(ctx, o, stdin)
		if err == nil {
			fmt.Fprintln(stdout, "enrolled")
		}
	} else {
		err = serve(ctx, o, stderr)
	}
	if err != nil {
		fmt.Fprintln(stderr, "labterm-agent:", err)
		return 1
	}
	return 0
}

func parse(args []string) (options, error) {
	var o options
	fs := flag.NewFlagSet("labterm-agent", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&o.hub, "hub", "", "the hub's origin, https://NAME:PORT")
	fs.StringVar(&o.machine, "machine", "", "this machine's enrolled name")
	fs.StringVar(&o.stateDir, "state-dir", "", "private state folder")
	if err := fs.Parse(args); err != nil {
		return o, err
	}
	if fs.NArg() != 0 {
		return o, errors.New("unexpected arguments (the one-time code is read from stdin)")
	}
	if _, err := agent.ParseHub(o.hub); err != nil {
		return o, err
	}
	if !agentproto.ValidMachine(o.machine) {
		return o, errors.New("--machine must be 1 to 24 letters, digits or hyphens")
	}
	if o.stateDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || !filepath.IsAbs(home) {
			return o, errors.New("cannot find this user's home folder; pass --state-dir")
		}
		o.stateDir = filepath.Join(home, ".local", "state", "labterm-agent")
	}
	if !filepath.IsAbs(o.stateDir) {
		return o, errors.New("--state-dir must be an absolute path")
	}
	o.stateDir = filepath.Clean(o.stateDir)
	return o, nil
}

// parseRepin reads repin's only flag, --state-dir (default as for run).
func parseRepin(args []string) (string, error) {
	var dir string
	fs := flag.NewFlagSet("labterm-agent repin", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&dir, "state-dir", "", "private state folder")
	if err := fs.Parse(args); err != nil {
		return "", err
	}
	if fs.NArg() != 0 {
		return "", errors.New("unexpected arguments")
	}
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil || !filepath.IsAbs(home) {
			return "", errors.New("cannot find this user's home folder; pass --state-dir")
		}
		dir = filepath.Join(home, ".local", "state", "labterm-agent")
	}
	if !filepath.IsAbs(dir) {
		return "", errors.New("--state-dir must be an absolute path")
	}
	return filepath.Clean(dir), nil
}

// readCode reads one line, at most 128 bytes, and trims surrounding space.
func readCode(r io.Reader) (string, error) {
	line, err := bufio.NewReader(io.LimitReader(r, 129)).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if len(line) > 128 {
		return "", errors.New("the one-time code is too long")
	}
	code := strings.TrimSpace(line)
	if code == "" {
		return "", errors.New("no one-time code on stdin")
	}
	return code, nil
}

func enroll(ctx context.Context, o options, stdin io.Reader) error {
	code, err := readCode(stdin)
	if err != nil {
		return err
	}
	key, err := agent.LoadOrCreateKey(o.stateDir)
	if err != nil {
		return err
	}
	a, err := agent.New(agent.Config{Hub: o.hub, Machine: o.machine, Key: key, Client: httpClient()})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	return a.Enroll(ctx, code)
}

// serve wires this machine's shells exactly as the gateway does for its own,
// then keeps the agent connected until ctx ends.
func serve(ctx context.Context, o options, stderr io.Writer) error {
	key, err := agent.LoadKey(o.stateDir)
	if err != nil {
		return err
	}
	tmux, err := lookTmux("tmux")
	if err != nil {
		return errors.New("tmux not found")
	}
	if tmux, err = filepath.Abs(tmux); err != nil {
		return err
	}
	me, err := user.Current()
	if err != nil || !filepath.IsAbs(me.HomeDir) {
		return errors.New("cannot find this user's home folder")
	}
	shell := os.Getenv("SHELL")
	if !filepath.IsAbs(shell) {
		shell = "/bin/sh"
	}
	manager, err := shells.New(shells.Config{Tmux: tmux, Home: me.HomeDir, LoginShell: shell})
	if err != nil {
		return err
	}
	a, err := agent.New(agent.Config{Hub: o.hub, Machine: o.machine, Key: key, Client: httpClient(), Shells: manager, StateDir: o.stateDir,
		Log: func(s string) { fmt.Fprintln(stderr, "labterm-agent:", s) }})
	if err != nil {
		return err
	}
	return a.Run(ctx)
}
