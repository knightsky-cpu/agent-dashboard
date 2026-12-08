// Package shells limits tmux operations to this gateway's named sessions.
package shells

import (
	"bytes"
	"context"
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
)

const Max = 8

type Shell struct {
	Name     string `json:"name"`
	Attached bool   `json:"attached"`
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
	// "<attached> <name>": tmux 3.8 prints control characters such as a tab as
	// "_", so the separator is a space, and the count comes first so the name is
	// the whole rest of the line (a session called "lab-term-1 x" stays invalid).
	out, err := m.command(ctx, "list-sessions", "-F", "#{session_attached} #{session_name}")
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
		// Only a line in the format asked for, "<count> <name>" with a decimal
		// count, is placed. Anything else (under tmux 3.6, the rest of a name
		// that holds a line break) is dropped (review 155 F3).
		// A line with no space leaves name empty, which is never valid.
		attached, name, _ := strings.Cut(line, " ")
		count, err := strconv.ParseUint(attached, 10, 32)
		if err != nil || !Valid(name) {
			continue
		}
		result = append(result, Shell{Name: name, Attached: count > 0})
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}
func (m *Manager) List(ctx context.Context) ([]Shell, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.list(ctx)
}
func (m *Manager) Create(ctx context.Context, name string) (string, error) {
	if name != "" && !Valid(name) {
		return "", ErrName
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := m.list(ctx)
	if err != nil {
		return "", err
	}
	if len(list) >= Max {
		return "", ErrLimit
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
		return "", ErrLimit
	}
	if _, err = m.command(ctx, "new-session", "-d", "-s", name, "-c", m.config.Home, "--", m.config.LoginShell, "-l"); err != nil {
		return name, err
	}
	// tmux cuts the status bar's session name at 10 characters by default, so
	// "[lab-term-1]" showed as "[lab-term-". Widen only this session, by exact
	// name ("=name:" is the session form set-option accepts, checked against
	// tmux 3.8); the owner's other sessions keep their settings. A failure here is
	// cosmetic, so the new shell is still returned.
	_, _ = m.command(ctx, "set-option", "-t", "="+name+":", "status-left-length", "48")
	return name, nil
}
func (m *Manager) Exists(ctx context.Context, name string) bool {
	if !Valid(name) {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := m.list(ctx)
	if err != nil {
		return false
	}
	for _, s := range list {
		if s.Name == name {
			return true
		}
	}
	return false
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
