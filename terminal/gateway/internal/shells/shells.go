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

// assign stores a fresh id on the named session (by exact name) and returns it.
func (m *Manager) assign(ctx context.Context, name string) (string, error) {
	id, err := newID()
	if err != nil {
		return "", err
	}
	if _, err := m.command(ctx, "set-option", "-t", "="+name+":", idOption, id); err != nil {
		return "", err
	}
	return id, nil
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
	// "<attached> <session id> <id> <session id> <name>": tmux 3.8 prints
	// control characters such as a tab as "_", so the separator is a space,
	// and the name comes last so it is the whole rest of the line (a session
	// called "lab-term-1 x" stays invalid). The id is the option's value as
	// set, which may be empty, or hold spaces if set by hand, so it is
	// whatever lies between the session id and its last repeat (review 198
	// F4): an id that is not valid is replaced below, never dropped.
	out, err := m.command(ctx, "list-sessions", "-F", "#{session_attached} #{session_id} #{"+idOption+"} #{session_id} #{session_name}")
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
		// Only a line in the format asked for, with a decimal count and the
		// same session id twice, is placed. Anything else (under tmux 3.6, the
		// rest of a name that holds a line break) is dropped (review 155 F3).
		fields := strings.SplitN(line, " ", 3)
		if len(fields) != 3 || !ValidSession(fields[1]) {
			continue
		}
		count, err := strconv.ParseUint(fields[0], 10, 32)
		if err != nil {
			continue
		}
		cut := strings.LastIndex(fields[2], " "+fields[1]+" ")
		if cut < 0 {
			continue
		}
		name := fields[2][cut+len(fields[1])+2:]
		if !Valid(name) {
			continue
		}
		result = append(result, Shell{Name: name, ID: fields[2][:cut], Attached: count > 0, Session: fields[1]})
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	// A shell with no valid id, or one an earlier shell already holds (an
	// option set by hand, or a global one), gets a fresh id now. One whose id
	// cannot be stored is left out: an id is never answered unless the
	// session holds it.
	held := make(map[string]bool)
	kept := result[:0]
	for _, s := range result {
		if !ValidID(s.ID) || held[s.ID] {
			id, err := m.assign(ctx, s.Name)
			if err != nil {
				continue
			}
			s.ID = id
		}
		held[s.ID] = true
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
	if _, err = m.command(ctx, "new-session", "-d", "-s", name, "-c", m.config.Home, "--", m.config.LoginShell, "-l"); err != nil {
		return Shell{Name: name}, err
	}
	id, err := m.assign(ctx, name)
	if err != nil {
		_, _ = m.command(ctx, "kill-session", "-t", "="+name)
		return Shell{}, err
	}
	// tmux cuts the status bar's session name at 10 characters by default, so
	// "[lab-term-1]" showed as "[lab-term-". Widen only this session, by exact
	// name ("=name:" is the session form set-option accepts, checked against
	// tmux 3.8); the owner's other sessions keep their settings. A failure here is
	// cosmetic, so the new shell is still returned.
	_, _ = m.command(ctx, "set-option", "-t", "="+name+":", "status-left-length", "48")
	return Shell{Name: name, ID: id}, nil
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
func (m *Manager) End(ctx context.Context, name string) error {
	if !Valid(name) {
		return ErrName
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := m.list(ctx)
	if err != nil {
		return err
	}
	found := false
	for _, s := range list {
		if s.Name == name {
			found = true
		}
	}
	if !found {
		return ErrNotFound
	}
	_, err = m.command(ctx, "kill-session", "-t", "="+name)
	return err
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
	if err != nil {
		return nil, errors.New("tmux command failed")
	}
	return out.Bytes(), nil
}
