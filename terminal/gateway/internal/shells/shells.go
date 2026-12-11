// Package shells limits tmux operations to this gateway's named sessions.
package shells

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	ErrName     = errors.New("invalid shell name")
	ErrLimit    = errors.New("shell limit")
	ErrNotFound = errors.New("shell not found")
	validName   = regexp.MustCompile(`^lab-term-[a-z0-9-]{1,32}$`)
	validID     = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
	validTmuxID = regexp.MustCompile(`^\$[0-9]{1,10}$`)
	validServer = regexp.MustCompile(`^[1-9][0-9]{0,9}$`)
)

const Max = 8

// idOption is the tmux session option that holds a shell's id (FT2,
// terminal-web-5). Being the session's own, it lasts exactly as long as the
// session; a tmux server restart takes it with the session.
const idOption = "@lab-term-id"

// Shell is one lab-term shell. ID is opaque, made at random by the gateway
// when the shell is made (or first listed, for a shell made before FT2), and
// never reused, so a client can tell a shell from a later one of the same name.
//
// Session is tmux's own session id ("$N"), unique for the tmux server's life:
// a ticket is bound to it, and the socket attaches by it, so a later shell of
// the same name is never attached (FT2b, review 198 F2). It is not sent to
// the page.
type Shell struct {
	Name     string `json:"name"`
	ID       string `json:"id"`
	Attached bool   `json:"attached"`
	Session  string `json:"-"`
	// Server is the tmux server's process id (FT2c, review 201 F4): when
	// the last session ends tmux exits, and the next server numbers its
	// sessions from "$0" again, so a session id alone does not name one
	// shell for good.
	Server string `json:"-"`
}
type Runner func(context.Context, []string, string) ([]byte, error)
type Config struct {
	Tmux, Home, LoginShell string
	Run                    Runner
}
type Manager struct {
	mu     sync.Mutex
	config Config
}
type NoServerError struct{}

func (*NoServerError) Error() string { return "tmux server unavailable" }

// errServerExited is a tmux command that reached a server as it exited
// (FT2d). When the last session ends, tmux's server exits; a command started
// in that moment can connect to the old server, which then goes. The client
// fails with exit status 1 and its whole output is one of its two messages
// for that: "server exited unexpectedly" (it lost the server) or "server
// exited" (the server shut it down). The command was never run.
var errServerExited = errors.New("tmux server exited")

// serverRetries and serverRetryGap bound the retries after errServerExited.
const (
	serverRetries  = 3
	serverRetryGap = 100 * time.Millisecond
)

// retrying runs a command that is safe to run again (it changed nothing)
// and tries it again, up to serverRetries times, serverRetryGap apart, only
// while it reached a server as it exited. Every other answer is final.
func (m *Manager) retrying(ctx context.Context, args ...string) ([]byte, error) {
	for try := 0; ; try++ {
		out, err := m.command(ctx, args...)
		if !errors.Is(err, errServerExited) || try == serverRetries {
			return out, err
		}
		timer := time.NewTimer(serverRetryGap)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

func New(c Config) (*Manager, error) {
	if !filepath.IsAbs(c.Tmux) || !filepath.IsAbs(c.Home) || !filepath.IsAbs(c.LoginShell) {
		return nil, errors.New("absolute command and home paths required")
	}
	if c.Run == nil {
		c.Run = run
	}
	return &Manager{config: c}, nil
}
func Valid(name string) bool { return validName.MatchString(name) }

// ValidSession: tmux's own session id, "$" and 1 to 10 digits.
func ValidSession(s string) bool { return validTmuxID.MatchString(s) }

// ValidServer: a tmux server's process id, a positive decimal number.
func ValidServer(s string) bool { return validServer.MatchString(s) }

// ValidID: 16 to 64 characters from [A-Za-z0-9_-].
func ValidID(id string) bool { return validID.MatchString(id) }

// newID is 18 random bytes, 24 characters of unpadded base64url.
func newID() (string, error) {
	b := make([]byte, 18)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// assign stores a fresh id on the session with tmux's id session and
// returns it.
func (m *Manager) assign(ctx context.Context, session string) (string, error) {
	id, err := newID()
	if err != nil {
		return "", err
	}
	if _, err := m.command(ctx, "set-option", "-t", session, idOption, id); err != nil {
		return "", err
	}
	return id, nil
}

// idOf reads the id stored on the session with tmux's id session ("" when
// none is set).
func (m *Manager) idOf(ctx context.Context, session string) (string, error) {
	out, err := m.command(ctx, "show-options", "-t", session, "-qv", idOption)
	if err != nil {
		return "", err
	}
	return strings.TrimSuffix(string(out), "\n"), nil
}
func (m *Manager) command(ctx context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := m.config.Run(ctx, append([]string{m.config.Tmux}, args...), m.config.Home)
	if len(out) > 65536 {
		return nil, errors.New("tmux output limit")
	}
	return out, err
}
func (m *Manager) list(ctx context.Context) ([]Shell, error) {
	// "<attached> <session id> <server pid> <name>": none of the first three
	// can hold a space, and the name is the whole rest of the line, which
	// must be a lab name exactly (FT2c, review 201 F3: tmux allows spaces,
	// ':', '.' and "$N" in names, so nothing may follow the name). tmux 3.8
	// prints control characters such as a tab as "_".
	out, err := m.retrying(ctx, "list-sessions", "-F", "#{session_attached} #{session_id} #{pid} #{session_name}")
	var absent *NoServerError
	if errors.As(err, &absent) {
		return []Shell{}, nil
	}
	if err != nil {
		return nil, err
	}
	result := make([]Shell, 0)
	// Only line breaks are trimmed: a name is the rest of its line exactly, so a
	// session called "lab-term-1 " (trailing space) never lists as lab-term-1.
	for _, line := range strings.Split(strings.TrimRight(string(out), "\n"), "\n") {
		// Only a line in the format asked for is placed. Anything else (under
		// tmux 3.6, the rest of a name that holds a line break) is dropped
		// (review 155 F3).
		fields := strings.SplitN(line, " ", 4)
		if len(fields) != 4 || !ValidSession(fields[1]) || !ValidServer(fields[2]) || !Valid(fields[3]) {
			continue
		}
		count, err := strconv.ParseUint(fields[0], 10, 32)
		if err != nil {
			continue
		}
		result = append(result, Shell{Name: fields[3], Attached: count > 0, Session: fields[1], Server: fields[2]})
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	// Each lab shell's id is read from that session alone, by tmux's own
	// session id. One with no valid id, or one an earlier shell already
	// holds, gets a fresh id now (review 198 F4: never dropped for it). One
	// whose id cannot be read or stored is left out: an id is never answered
	// unless the session holds it.
	held := make(map[string]bool)
	kept := result[:0]
	for _, s := range result {
		id, err := m.idOf(ctx, s.Session)
		if err != nil {
			continue
		}
		if !ValidID(id) || held[id] {
			if id, err = m.assign(ctx, s.Session); err != nil {
				continue
			}
		}
		s.ID = id
		held[id] = true
		kept = append(kept, s)
	}
	return kept, nil
}
func (m *Manager) List(ctx context.Context) ([]Shell, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.list(ctx)
}

// Create makes a shell and returns its name (CreateShell also gives its id).
func (m *Manager) Create(ctx context.Context, name string) (string, error) {
	s, err := m.CreateShell(ctx, name)
	return s.Name, err
}

// CreateShell makes a shell, named name or the lowest free lab-term-<n>, and
// stores a fresh id on it. A shell whose id cannot be stored is ended again.
func (m *Manager) CreateShell(ctx context.Context, name string) (Shell, error) {
	if name != "" && !Valid(name) {
		return Shell{}, ErrName
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := m.list(ctx)
	if err != nil {
		return Shell{}, err
	}
	if len(list) >= Max {
		return Shell{}, ErrLimit
	}
	used := make(map[string]bool)
	for _, s := range list {
		used[s.Name] = true
	}
	if name == "" {
		for n := 1; ; n++ {
			name = "lab-term-" + strconv.Itoa(n)
			if !used[name] {
				break
			}
		}
	}
	if used[name] {
		return Shell{}, ErrLimit
	}
	// tmux prints the new session's own id and its server's pid (FT2c):
	// from here on the session is named by its id, never by its name.
	out, err := m.retrying(ctx, "new-session", "-d", "-s", name, "-c", m.config.Home, "-P", "-F", "#{session_id} #{pid}", "--", m.config.LoginShell, "-l")
	if err != nil {
		return Shell{Name: name}, err
	}
	session, server, _ := strings.Cut(strings.TrimSuffix(string(out), "\n"), " ")
	if !ValidSession(session) || !ValidServer(server) {
		_, _ = m.command(ctx, "kill-session", "-t", "="+name)
		return Shell{}, errors.New("tmux new-session answer")
	}
	id, err := m.assign(ctx, session)
	if err != nil {
		_, _ = m.command(ctx, "kill-session", "-t", session)
		return Shell{}, err
	}
	// tmux cuts the status bar's session name at 10 characters by default, so
	// "[lab-term-1]" showed as "[lab-term-". Widen only this session; the
	// owner's other sessions keep their settings. A failure here is
	// cosmetic, so the new shell is still returned.
	_, _ = m.command(ctx, "set-option", "-t", session, "status-left-length", "48")
	return Shell{Name: name, ID: id, Session: session, Server: server}, nil
}
func (m *Manager) Exists(ctx context.Context, name string) bool {
	_, ok := m.Lookup(ctx, name)
	return ok
}

// Lookup returns the named shell, with its id.
func (m *Manager) Lookup(ctx context.Context, name string) (Shell, bool) {
	if !Valid(name) {
		return Shell{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := m.list(ctx)
	if err != nil {
		return Shell{}, false
	}
	for _, s := range list {
		if s.Name == name {
			return s, true
		}
	}
	return Shell{}, false
}

// End kills the named shell. A non-empty id must also match the shell (TH1-7).
func (m *Manager) End(ctx context.Context, name, id string) error {
	if !Valid(name) {
		return ErrName
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := m.list(ctx)
	if err != nil {
		return err
	}
	for _, s := range list {
		if s.Name == name {
			// TH1-7: a non-empty id must be this shell's, checked under the
			// lock that kills it. An empty id is the name-only end.
			if id != "" && s.ID != id {
				return ErrNotFound
			}
			_, err = m.command(ctx, "kill-session", "-t", s.Session)
			return err
		}
	}
	return ErrNotFound
}

// Verify reports whether s, as bound to a ticket, is still exactly that
// shell: the same tmux server, the same session id and the same shell id, in
// one query of that session (FT2c, review 201 F4). An attach checks it just
// before it starts, however late the first resize comes.
func (m *Manager) Verify(ctx context.Context, s Shell) bool {
	if !ValidServer(s.Server) || !ValidSession(s.Session) || !ValidID(s.ID) {
		return false
	}
	out, err := m.command(ctx, "display-message", "-p", "-t", s.Session, "#{pid} #{session_id} #{"+idOption+"}")
	return err == nil && string(out) == s.Server+" "+s.Session+" "+s.ID+"\n"
}

// AttachSession is the argv that attaches tmux's own session id ("$N").
func (m *Manager) AttachSession(session string) ([]string, error) {
	if !ValidSession(session) {
		return nil, ErrName
	}
	return []string{m.config.Tmux, "attach-session", "-t", session}, nil
}

func (m *Manager) Attach(name string) ([]string, error) {
	if !Valid(name) {
		return nil, ErrName
	}
	return []string{m.config.Tmux, "attach-session", "-t", "=" + name}, nil
}

type cappedBuffer struct {
	bytes.Buffer
	overflow bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	n := len(p)
	remaining := 65536 - b.Len()
	if n > remaining {
		b.overflow = true
		p = p[:remaining]
	}
	_, _ = b.Buffer.Write(p)
	if b.overflow {
		return n, errors.New("tmux output limit")
	}
	return n, nil
}
func run(ctx context.Context, argv []string, dir string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Dir = dir
	cmd.WaitDelay = 250 * time.Millisecond
	var out cappedBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if out.overflow {
		return nil, errors.New("tmux output limit")
	}
	// tmux uses exit 1 when no server exists; other failures stay failures.
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 && (strings.HasPrefix(out.String(), "no server running on ") || strings.HasPrefix(out.String(), "error connecting to ") && strings.Contains(out.String(), "No such file or directory")) {
		return nil, &NoServerError{}
	}
	if errors.As(err, &exit) && exit.ExitCode() == 1 && (out.String() == "server exited unexpectedly\n" || out.String() == "server exited\n") {
		return nil, errServerExited
	}
	if err != nil {
		return nil, errors.New("tmux command failed")
	}
	return out.Bytes(), nil
}
