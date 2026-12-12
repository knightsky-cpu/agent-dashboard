// Command labterm is the lab terminal gateway.
//
//	labterm serve --listen 127.0.0.1:PORT --host NAME[:PORT] --state-dir DIR [--web DIR] [--machine NAME]
//	labterm admin bootstrap|kill|clear-kill|reset|status|agent-code|agents [--state-dir DIR]
//	labterm admin agent-remove [--] NAME [--state-dir DIR]
//
// serve listens on loopback only; `tailscale serve` is the only way in.
// admin talks to the running gateway through its private socket in the state
// folder: this is how the owner reads a first-enrollment code, on this machine.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"agentdashboard/terminal/gateway/internal/admin"
	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
	"agentdashboard/terminal/gateway/internal/api"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/device"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/webauthn"
	"agentdashboard/terminal/gateway/internal/wsterm"
)

type serveConfig struct {
	listen, host, stateDir, web, machine string
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: labterm serve … | labterm admin <command>")
		return 2
	}
	switch args[0] {
	case "serve":
		c, err := parseServe(args[1:])
		if err != nil {
			fmt.Fprintln(stderr, "labterm:", err)
			return 2
		}
		if err := serve(c, stderr); err != nil {
			fmt.Fprintln(stderr, "labterm:", err)
			return 1
		}
		return 0
	case "admin":
		command, dir, err := parseAdmin(args[1:])
		if err != nil {
			fmt.Fprintln(stderr, "labterm:", err)
			return 2
		}
		reply, err := admin.Client(filepath.Join(dir, "admin.sock"), command)
		if err != nil {
			fmt.Fprintln(stderr, "labterm:", err)
			return 1
		}
		fmt.Fprintln(stdout, reply)
		return 0
	}
	fmt.Fprintln(stderr, "labterm: unknown command")
	return 2
}

func parseServe(args []string) (serveConfig, error) {
	var c serveConfig
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&c.listen, "listen", "", "loopback address and port")
	fs.StringVar(&c.host, "host", "", "tailnet HTTPS name, with its port if not 443")
	fs.StringVar(&c.stateDir, "state-dir", "", "private state folder")
	fs.StringVar(&c.web, "web", "", "page folder")
	fs.StringVar(&c.machine, "machine", "", "this machine's display name")
	if err := fs.Parse(args); err != nil {
		return c, err
	}
	if fs.NArg() != 0 {
		return c, errors.New("unexpected arguments")
	}
	host, port, err := net.SplitHostPort(c.listen)
	ip := net.ParseIP(host)
	n, perr := strconv.Atoi(port)
	if err != nil || ip == nil || !ip.IsLoopback() || perr != nil || n < 1 || n > 65535 {
		return c, errors.New("--listen must be a loopback IP address and port")
	}
	u, err := url.Parse("https://" + c.host)
	if c.host == "" || err != nil || u.Host != c.host || u.Hostname() == "" || u.User != nil || strings.ContainsAny(c.host, "/@ ") {
		return c, errors.New("--host must be a host name, with an optional port")
	}
	if !filepath.IsAbs(c.stateDir) || (c.web != "" && !filepath.IsAbs(c.web)) {
		return c, errors.New("--state-dir and --web must be absolute paths")
	}
	c.stateDir = filepath.Clean(c.stateDir)
	if c.web != "" {
		c.web = filepath.Clean(c.web)
	}
	if c.machine == "" {
		c.machine = machineFromHostname()
	}
	if !agentproto.ValidMachine(c.machine) {
		return c, errors.New("--machine must be 1 to 24 letters, digits or hyphens")
	}
	return c, nil
}

// machineFromHostname turns the host name into a name the page's tab keys
// accept: its first label, letters, digits and hyphens only, at most 24.
func machineFromHostname() string {
	name, _ := hostName()
	name, _, _ = strings.Cut(name, ".")
	var b strings.Builder
	for _, r := range name {
		if (r == '-' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') && b.Len() < 24 {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// hostName is os.Hostname, replaceable in tests.
var hostName = os.Hostname

func parseAdmin(args []string) (command, dir string, err error) {
	if len(args) == 0 {
		return "", "", errors.New("admin needs a command")
	}
	command = args[0]
	rest := args[1:]
	switch command {
	case "bootstrap", "kill", "clear-kill", "reset", "status", "agent-code", "agents":
	case "agent-remove":
		// The name comes first; one that looks like a flag is refused unless
		// "--" comes before it (review 145 F5: a name may start with "-").
		escaped := len(rest) > 1 && rest[0] == "--"
		if escaped {
			rest = rest[1:]
		}
		if len(rest) == 0 || !agentproto.ValidMachine(rest[0]) || (!escaped && strings.HasPrefix(rest[0], "-")) {
			return "", "", errors.New("agent-remove needs a machine name")
		}
		command += " " + rest[0]
		rest = rest[1:]
	default:
		return "", "", errors.New("unknown admin command")
	}
	fs := flag.NewFlagSet("admin", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	home, _ := os.UserHomeDir()
	fs.StringVar(&dir, "state-dir", filepath.Join(home, ".local", "state", "labterm"), "private state folder")
	if err := fs.Parse(rest); err != nil {
		return "", "", err
	}
	if fs.NArg() != 0 || !filepath.IsAbs(dir) {
		return "", "", errors.New("bad admin arguments")
	}
	return command, dir, nil
}

// stateOwner is os.Getuid; a test replaces it to prove the owner check.
var stateOwner = os.Getuid

// prepareStateDir creates the folder 0700, or accepts an existing one only if
// it is a real directory owned by this user and closed to everyone else.
func prepareStateDir(dir string) error {
	// Clean first: lstat of "link/" or "link/." follows the link.
	dir = filepath.Clean(dir)
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		return os.Chmod(dir, 0o700)
	}
	if err != nil {
		return err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !ok || st.Uid != uint32(stateOwner()) || info.Mode().Perm()&0o077 != 0 {
		return errors.New("state folder must be a 0700 directory owned by this user")
	}
	return nil
}

// stateChecked and stateOpened, when set by a test, run just before and just
// after loadState opens path: they let a test change the file at that moment.
var stateChecked, stateOpened func(path string)

// loadState reads a state file (devices.json, agents.json): nil when there is
// none, an error unless it is a regular 0600 file owned by this user. It opens
// the final path with O_NOFOLLOW (a symlink is refused, never followed) and
// O_NONBLOCK (a FIFO never blocks), then checks the open descriptor with
// fstat, so the file checked is the file read (reviews 142 F6, 144 M3).
func loadState(path string) ([]byte, error) {
	if stateChecked != nil {
		stateChecked(path)
	}
	refused := errors.New(filepath.Base(path) + " must be a 0600 file owned by this user")
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, refused
	}
	defer f.Close()
	if stateOpened != nil {
		stateOpened(path)
	}
	info, err := f.Stat()
	if err != nil {
		return nil, refused
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	// Exactly the mode saveState writes: a regular file, 0600, no special bits.
	if info.Mode() != 0o600 || !ok || st.Uid != uint32(stateOwner()) {
		return nil, refused
	}
	b, err := io.ReadAll(f)
	if err == nil && len(b) == 0 {
		// An empty file is damage (a crash mid-write cannot produce one: writes are atomic).
		return nil, errors.New(filepath.Base(path) + " is empty")
	}
	return b, err
}

// saveState writes a state file atomically: a 0600 temporary file in the
// same folder, synced, then renamed over the old one.
func saveState(path string, b []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), "."+strings.TrimSuffix(filepath.Base(path), ".json")+"-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

// auditCap is the size past which audit.log is rotated, once, to audit.log.1
// (gateway-2): the two files together hold at most about twice this.
const auditCap = 8 << 20

// auditFile is audit.log, capped. The audit log writes each line with one
// Write, under its own lock, so a rotation always falls between lines.
type auditFile struct {
	mu    sync.Mutex
	path  string
	limit int64
	file  *os.File
	size  int64
	// orphaned is set while the handle is audit.log.1 and no audit.log
	// exists: a rotation's open and its naming back both failed (review 181
	// F1). Each write then retries only the open.
	orphaned bool
	// open and rename, test seams, are os.OpenFile and os.Rename when nil.
	open   func(string, int, os.FileMode) (*os.File, error)
	rename func(string, string) error
}

func (a *auditFile) openFile(name string, flag int, perm os.FileMode) (*os.File, error) {
	if a.open != nil {
		return a.open(name, flag, perm)
	}
	return os.OpenFile(name, flag, perm)
}

func (a *auditFile) renameFile(from, to string) error {
	if a.rename != nil {
		return a.rename(from, to)
	}
	return os.Rename(from, to)
}

func openAuditFile(path string, limit int64) (*auditFile, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	return &auditFile{path: path, limit: limit, file: f, size: info.Size()}, nil
}

// Write rotates first when the line would take a non-empty audit.log past the
// cap. If the rotation fails, the line still goes to the current file and the
// next line tries again: an audit line is never dropped for retention.
func (a *auditFile) Write(b []byte) (int, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.orphaned {
		a.reopenLocked()
	} else if a.size > 0 && a.size+int64(len(b)) > a.limit {
		a.rotateLocked()
	}
	n, err := a.file.Write(b)
	a.size += int64(n)
	return n, err
}

// rotateLocked keeps audit.log as audit.log.1 and starts a new audit.log.
// Nothing is ever truncated and no other file is used (review 181 F1): the
// handle goes on writing to whichever file holds its lines. audit.log is
// renamed to audit.log.1, and a new audit.log is opened for append. If that
// open fails, audit.log.1 is named audit.log again, so nothing has changed and
// the next line over the cap tries the whole rotation again. If naming it back
// fails too, lines go on to audit.log.1 through the same handle and each write
// retries only the open.
func (a *auditFile) rotateLocked() {
	if a.renameFile(a.path, a.path+".1") != nil {
		return
	}
	if a.openLocked() {
		return
	}
	a.orphaned = a.renameFile(a.path+".1", a.path) != nil
}

// reopenLocked retries the open of a rotation whose naming back failed.
func (a *auditFile) reopenLocked() {
	a.orphaned = !a.openLocked()
}

// openLocked opens a new audit.log for append and makes it the handle.
func (a *auditFile) openLocked() bool {
	f, err := a.openFile(a.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return false
	}
	var size int64
	if info, err := f.Stat(); err == nil {
		size = info.Size()
	}
	a.file.Close()
	a.file, a.size = f, size
	return true
}

func (a *auditFile) Close() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.file.Close()
}

// openAgents loads the enrolled terminal agents (T4) from agents.json in the
// state folder, under the same rules as devices.json, and saves every change.
// killed is the kill switch: while it is on no agent connects or enrolls and
// no agent code is given out.
func openAgents(dir, origin, hub string, killed func() bool, log *audit.Log, stderr io.Writer) (*agents.Registry, error) {
	path := filepath.Join(dir, "agents.json")
	saved, err := loadState(path)
	if err != nil {
		return nil, err
	}
	return agents.New(agents.Config{Origin: origin, Hub: hub, Saved: saved, Killed: killed, Audit: log, Save: func(b []byte) error {
		err := saveState(path, b)
		if err != nil {
			fmt.Fprintln(stderr, "labterm: could not save agents:", err)
		}
		return err
	}})
}

// agentCommands are the admin socket's agent commands, and its kill switch,
// which also ends every agent connection, stream and handshake at once, and
// the enrollment window.
func agentCommands(reg *agents.Registry, kill func() error) admin.Commands {
	return admin.Commands{
		// A kill that could not be saved still ends every agent connection.
		Kill:      func() error { err := kill(); reg.CloseAll(); return err },
		AgentCode: reg.NewCode,
		Agents: func() []string {
			var lines []string
			for _, m := range reg.Machines() {
				// PB item 7: the pinned owner set the agent's hello reported.
				state, owner := "offline", "-"
				if m.Online {
					state, owner = "online", "unpinned"
					if m.Owner != "" {
						owner = m.Owner
					}
				}
				lines = append(lines, m.Name+" "+state+" owner="+owner)
			}
			return lines
		},
		AgentRemove: reg.Remove,
	}
}

func serve(c serveConfig, stderr io.Writer) error {
	if err := prepareStateDir(c.stateDir); err != nil {
		return err
	}
	tmux, err := exec.LookPath("tmux")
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
	logFile, err := openAuditFile(filepath.Join(c.stateDir, "audit.log"), auditCap)
	if err != nil {
		return err
	}
	defer logFile.Close()
	log, err := audit.New(logFile, nil, nil)
	if err != nil {
		return err
	}
	gateway, commands, err := assemble(c, shells.Config{Tmux: tmux, Home: me.HomeDir, LoginShell: shell}, log, stderr)
	if err != nil {
		return err
	}
	control, err := admin.Serve(filepath.Join(c.stateDir, "admin.sock"), commands)
	if err != nil {
		return err
	}
	defer control.Close()
	listener, err := net.Listen("tcp", c.listen)
	if err != nil {
		return err
	}
	server := &http.Server{Handler: gateway, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	fmt.Fprintln(stderr, "labterm: listening on", c.listen, "for", origin(c))
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = gateway.Close(shutdown)
	return server.Shutdown(shutdown)
}

func origin(c serveConfig) string { return "https://" + c.host }

// assemble wires the gateway from a prepared state folder: one session table,
// the device registry on it (devices.json), one bridge, the shells, the agents
// (agents.json) and the API, all writing to the one audit log, and the admin
// socket's commands.
func assemble(c serveConfig, sh shells.Config, log *audit.Log, stderr io.Writer) (*api.API, admin.Commands, error) {
	origin := origin(c)
	u, _ := url.Parse(origin)
	table, err := session.New(session.Config{AbsoluteTTL: 24 * time.Hour, IdleTTL: 4 * time.Hour, TicketTTL: 30 * time.Second, BootstrapTTL: 10 * time.Minute, BootstrapAttempts: 5, Audit: log})
	if err != nil {
		return nil, admin.Commands{}, err
	}
	// Paired devices survive restarts (pass W7); sessions never do.
	statePath := filepath.Join(c.stateDir, "devices.json")
	saved, err := loadState(statePath)
	if err != nil {
		return nil, admin.Commands{}, err
	}
	registry, err := device.New(device.Config{Sessions: table, WebAuthn: webauthn.Config{RPID: u.Hostname(), Origin: origin}, Audit: log,
		Saved: saved, Save: func(b []byte) error {
			err := saveState(statePath, b)
			if err != nil {
				fmt.Fprintln(stderr, "labterm: could not save devices:", err)
			}
			return err
		}})
	if err != nil {
		return nil, admin.Commands{}, err
	}
	bridge, err := wsterm.New(origin, table)
	if err != nil {
		return nil, admin.Commands{}, err
	}
	table.OnEnd(bridge.End)
	manager, err := shells.New(sh)
	if err != nil {
		return nil, admin.Commands{}, err
	}
	hub, err := openAgents(c.stateDir, origin, c.machine, func() bool { return registry.Counts().Killed }, log, stderr)
	if err != nil {
		return nil, admin.Commands{}, err
	}
	gateway, err := api.New(api.Config{Host: c.host, Machine: c.machine, Web: c.web, Sessions: table, Devices: registry, Bridge: bridge, Shells: manager, Audit: log, Agents: hub})
	if err != nil {
		return nil, admin.Commands{}, err
	}
	commands := agentCommands(hub, registry.Kill)
	commands.Bootstrap = table.NewBootstrap
	commands.ClearKill = registry.ClearKill
	commands.Reset = registry.Reset
	commands.Status = func() string { return statusLine(registry.Counts(), registry.Unsaved()) }
	return gateway, commands, nil
}

// statusLine is labterm admin status's reply. dropped_endorsements counts
// the stored endorsements this run's load of devices.json dropped (PBc).
func statusLine(n device.RegistryCounts, unsaved bool) string {
	line := fmt.Sprintf("devices=%d revoked=%d passkeys=%d dropped_endorsements=%d killed=%t", n.Devices, n.Revoked, n.Passkeys, n.DroppedEndorsements, n.Killed)
	// DS1: devices.json is behind memory until a save succeeds.
	if unsaved {
		line += " unsaved=1"
	}
	return line
}
