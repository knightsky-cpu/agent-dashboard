package shells

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// Pass H5t: review 135 W4-1 to W4-3, review 155 F1 and F3, and review 128
// F10 at the unit level.

// h5tTmux answers list-sessions with list and fails the commands in fail.
type h5tTmux struct {
	list  string // FT2b's form; FT2c's is made from it (fake_ft2c_test.go)
	fail  map[string]bool
	calls [][]string
	ids   map[string]string // FT2c: ids set since, by session id
}

func (f *h5tTmux) run(_ context.Context, argv []string, _ string) ([]byte, error) {
	f.calls = append(f.calls, append([]string(nil), argv...))
	// FT2: "set-option <option>" fails only that option's set-option.
	if f.fail[argv[1]] || len(argv) > 4 && f.fail[argv[1]+" "+argv[4]] {
		return nil, errors.New("tmux command failed")
	}
	list, ids := fromFT2b(f.list)
	if f.ids == nil {
		f.ids = map[string]string{}
	}
	for k, v := range f.ids {
		ids[k] = v
	}
	out, _ := answer(argv, list, ids, "$90")
	for k, v := range ids {
		f.ids[k] = v
	}
	return out, nil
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
// the new shell. FT2: only the width's set-option fails here; the shell's id
// must be stored (shells_ft2_test.go).
func TestH5SetOptionFailureKeepsShell(t *testing.T) {
	f := &h5tTmux{fail: map[string]bool{"set-option status-left-length": true}}
	name, err := h5tManager(t, f).Create(context.Background(), "")
	if err != nil || name != "lab-term-1" {
		t.Fatal("create with a failing set-option", name, err)
	}
	if f.ran("set-option") != 2 {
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
	// FT2: the id's set-option comes between the two.
	// FT2c: new-session prints the new session's id, which names it from then.
	if want := []string{"/fake/tmux", "new-session", "-d", "-s", "lab-term-x", "-c", "/fake-home", "-P", "-F", "#{session_id} #{pid}", "--", "/bin/sh", "-l"}; !reflect.DeepEqual(f.calls[len(f.calls)-3], want) {
		t.Fatalf("new-session argv %q", f.calls[len(f.calls)-3])
	}
	if want := []string{"/fake/tmux", "set-option", "-t", "$90", "status-left-length", "48"}; !reflect.DeepEqual(f.calls[len(f.calls)-1], want) {
		t.Fatalf("set-option argv %q", f.calls[len(f.calls)-1])
	}
}

// Review 155 F1: tmux 3.6 keeps control characters in names, so a trailing
// tab or CR on the last line (no newline after it) is part of that name, and
// the session is not a lab-term shell.
func TestH5TrailingTabOrCROnLastLine(t *testing.T) {
	for _, tail := range []string{"\t", "\r", "\r\n", " \t", "\x00"} {
		f := &h5tTmux{list: "1 $1 id-lab-term-1-0001 $1 lab-term-1\n0 $2 id-lab-term-2-0001 $2 lab-term-2" + tail}
		list, err := h5tManager(t, f).List(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if want := []Shell{{Name: "lab-term-1", ID: "id-lab-term-1-0001", Attached: true, Session: "$1", Server: fakePid}}; !reflect.DeepEqual(list, want) {
			t.Fatalf("tail %q: list=%v", tail, list)
		}
		if h5tManager(t, f).Exists(context.Background(), "lab-term-2") {
			t.Fatalf("tail %q: lab-term-2 exists", tail)
		}
	}
	// Without the stray character the same line is a shell.
	f := &h5tTmux{list: strings.Join([]string{"1 $1 id-lab-term-1-0001 $1 lab-term-1", "0 $2 id-lab-term-2-0001 $2 lab-term-2"}, "\n")}
	if list, _ := h5tManager(t, f).List(context.Background()); len(list) != 2 {
		t.Fatal(list)
	}
}

// Review 155 F3: only "<decimal count> <session id> <id> <session id>
// <name>" (FT2 added the id, FT2b the session ids), the format asked for, is
// placed. A bare line, or one whose count is not a plain decimal number, is
// dropped: under tmux 3.6 it can be the rest of a name with a line break in it.
// Test fakes answer in the same format.
func TestH5ListDropsLinesItCannotPlace(t *testing.T) {
	f := &h5tTmux{list: "1 $1 id-lab-term-1-0001 $1 lab-term-1\nlab-term-2\nx $3 id-lab-term-3-0001 $3 lab-term-3\n+1 $4 id-lab-term-4-0001 $4 lab-term-4\n-1 $5 id-lab-term-5-0001 $5 lab-term-5\n 0 $6 id-lab-term-6-0001 $6 lab-term-6\n0 $7 id-lab-term-7-0001 $7 lab-term-7\n00 $8 id-lab-term-8-0001 $8 lab-term-8\n2 $9 id-lab-term-9-0001 $9 lab-term-9"}
	list, err := h5tManager(t, f).List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []Shell{{Name: "lab-term-1", ID: "id-lab-term-1-0001", Attached: true, Session: "$1", Server: fakePid}, {Name: "lab-term-7", ID: "id-lab-term-7-0001", Attached: false, Session: "$7", Server: fakePid}, {Name: "lab-term-8", ID: "id-lab-term-8-0001", Attached: false, Session: "$8", Server: fakePid}, {Name: "lab-term-9", ID: "id-lab-term-9-0001", Attached: true, Session: "$9", Server: fakePid}}
	if !reflect.DeepEqual(list, want) {
		t.Fatalf("list=%v", list)
	}
	for _, name := range []string{"lab-term-2", "lab-term-3", "lab-term-4", "lab-term-5", "lab-term-6"} {
		if h5tManager(t, f).Exists(context.Background(), name) {
			t.Fatal(name, "placed from a line it cannot place")
		}
	}
}

// Review 128 F10: Attach names the session exactly and refuses a bad name.
func TestH5Attach(t *testing.T) {
	f := &h5tTmux{}
	m := h5tManager(t, f)
	argv, err := m.Attach("lab-term-3")
	if err != nil || !reflect.DeepEqual(argv, []string{"/fake/tmux", "attach-session", "-t", "=lab-term-3"}) {
		t.Fatalf("attach argv %q %v", argv, err)
	}
	for _, bad := range []string{"", "other", "lab-term-", "lab-term-UP", "=lab-term-1", "lab-term-1 x"} {
		if argv, err := m.Attach(bad); !errors.Is(err, ErrName) || argv != nil {
			t.Fatalf("attach %q: %q %v", bad, argv, err)
		}
	}
	if len(f.calls) != 0 {
		t.Fatal("Attach ran tmux", f.calls)
	}
}

// Review 128 F10: ending a shell that is not listed is ErrNotFound and kills
// nothing; a failed list is an error and kills nothing.
func TestH5EndMissingShell(t *testing.T) {
	f := &h5tTmux{list: "0 $1 id-lab-term-1-0001 $1 lab-term-1\n0 $2 id-lab-term-2-0001 $2 lab-term-2"}
	m := h5tManager(t, f)
	if err := m.End(context.Background(), "lab-term-3", ""); !errors.Is(err, ErrNotFound) {
		t.Fatal("end of a missing shell", err)
	}
	f.fail = map[string]bool{"list-sessions": true}
	if err := m.End(context.Background(), "lab-term-1", ""); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatal("end with a failed list", err)
	}
	if f.ran("kill-session") != 0 {
		t.Fatal("a session was killed", f.calls)
	}
	f.fail = nil
	if err := m.End(context.Background(), "lab-term-2", ""); err != nil || f.ran("kill-session") != 1 {
		t.Fatal("end of a listed shell", err)
	}
}

// Review 128 F10: creating a shell whose name is taken is refused (ErrLimit)
// without asking tmux for a new session.
func TestH5DuplicateCreate(t *testing.T) {
	f := &h5tTmux{list: "1 $24 id-lab-term-x-0001 $24 lab-term-x"}
	m := h5tManager(t, f)
	if name, err := m.Create(context.Background(), "lab-term-x"); !errors.Is(err, ErrLimit) || name != "" {
		t.Fatal("duplicate create", name, err)
	}
	if f.ran("new-session") != 0 || f.ran("set-option") != 0 {
		t.Fatal("tmux asked to make a duplicate", f.calls)
	}
	if name, err := m.Create(context.Background(), "lab-term-y"); err != nil || name != "lab-term-y" {
		t.Fatal("a free name", name, err)
	}
}
