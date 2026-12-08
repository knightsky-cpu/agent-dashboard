package shells

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// Pass H5t: review 135 W4-1 to W4-3 and review 155 F1.

// h5tTmux answers list-sessions with list and fails the commands in fail.
type h5tTmux struct {
	list  string
	fail  map[string]bool
	calls [][]string
}

func (f *h5tTmux) run(_ context.Context, argv []string, _ string) ([]byte, error) {
	f.calls = append(f.calls, append([]string(nil), argv...))
	if f.fail[argv[1]] {
		return nil, errors.New("tmux command failed")
	}
	if argv[1] == "list-sessions" {
		return []byte(f.list), nil
	}
	return nil, nil
}

func (f *h5tTmux) ran(command string) int {
	n := 0
	for _, c := range f.calls {
		if c[1] == command {
			n++
		}
	}
	return n
}

func h5tManager(t *testing.T, f *h5tTmux) *Manager {
	t.Helper()
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: f.run})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// W4-1: the status-bar width is cosmetic: a failed set-option still returns
// the new shell.
func TestH5SetOptionFailureKeepsShell(t *testing.T) {
	f := &h5tTmux{fail: map[string]bool{"set-option": true}}
	name, err := h5tManager(t, f).Create(context.Background(), "")
	if err != nil || name != "lab-term-1" {
		t.Fatal("create with a failing set-option", name, err)
	}
	if f.ran("set-option") != 1 {
		t.Fatal("set-option not tried")
	}
}

// W4-2: a failed new-session ends Create with its error; nothing is widened.
func TestH5NewSessionFailureStops(t *testing.T) {
	f := &h5tTmux{fail: map[string]bool{"new-session": true}}
	if _, err := h5tManager(t, f).Create(context.Background(), ""); err == nil {
		t.Fatal("a failed new-session reported success")
	}
	if f.ran("set-option") != 0 {
		t.Fatal("set-option ran for a session that was never made")
	}
}

// W4-3: an explicit valid name is the session widened, by exact name.
func TestH5NamedCreateWidensThatSession(t *testing.T) {
	f := &h5tTmux{}
	name, err := h5tManager(t, f).Create(context.Background(), "lab-term-x")
	if err != nil || name != "lab-term-x" {
		t.Fatal(name, err)
	}
	if want := []string{"/fake/tmux", "new-session", "-d", "-s", "lab-term-x", "-c", "/fake-home", "--", "/bin/sh", "-l"}; !reflect.DeepEqual(f.calls[len(f.calls)-2], want) {
		t.Fatalf("new-session argv %q", f.calls[len(f.calls)-2])
	}
	if want := []string{"/fake/tmux", "set-option", "-t", "=lab-term-x:", "status-left-length", "48"}; !reflect.DeepEqual(f.calls[len(f.calls)-1], want) {
		t.Fatalf("set-option argv %q", f.calls[len(f.calls)-1])
	}
}

// Review 155 F1: tmux 3.6 keeps control characters in names, so a trailing
// tab or CR on the last line (no newline after it) is part of that name, and
// the session is not a lab-term shell.
func TestH5TrailingTabOrCROnLastLine(t *testing.T) {
	for _, tail := range []string{"\t", "\r", "\r\n", " \t", "\x00"} {
		f := &h5tTmux{list: "1 lab-term-1\n0 lab-term-2" + tail}
		list, err := h5tManager(t, f).List(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if want := []Shell{{"lab-term-1", true}}; !reflect.DeepEqual(list, want) {
			t.Fatalf("tail %q: list=%v", tail, list)
		}
		if h5tManager(t, f).Exists(context.Background(), "lab-term-2") {
			t.Fatalf("tail %q: lab-term-2 exists", tail)
		}
	}
	// Without the stray character the same line is a shell.
	f := &h5tTmux{list: strings.Join([]string{"1 lab-term-1", "0 lab-term-2"}, "\n")}
	if list, _ := h5tManager(t, f).List(context.Background()); len(list) != 2 {
		t.Fatal(list)
	}
}
