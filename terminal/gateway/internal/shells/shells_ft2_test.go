package shells

import (
	"context"
	"errors"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// Pass FT2, terminal-web-5's gateway half: every shell carries an id, an
// opaque string of 16 to 64 characters from [A-Za-z0-9_-], given when the
// shell is made and stored on its tmux session as the @lab-term-id option,
// so it lasts as long as the session and a tmux server restart never brings
// an old one back. A shell made before FT2 gets one the first time it is
// listed.

// ft2Tmux is a stateful fake tmux: sessions, their attached count and their
// @lab-term-id option. It answers list-sessions in whatever -F format it is
// asked for.
type ft2Tmux struct {
	mu       sync.Mutex
	sessions map[string]*ft2Session
	calls    [][]string
	failID   bool // set-option of @lab-term-id fails
	next     int  // FT2b: tmux's own session ids, $0 upward, never reused
}

type ft2Session struct {
	attached bool
	id       string
	tmuxID   string // FT2b: #{session_id}; given at new-session when empty
}

func newFT2Tmux() *ft2Tmux { return &ft2Tmux{sessions: map[string]*ft2Session{}} }

func (f *ft2Tmux) run(_ context.Context, argv []string, _ string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, append([]string(nil), argv...))
	// FT2c: sessions are named by their own id; see fake_ft2c_test.go.
	bySession := func(sid string) (string, *ft2Session) {
		for name, s := range f.sessions {
			if s.tmuxID == sid {
				return name, s
			}
		}
		return "", nil
	}
	switch argv[1] {
	case "list-sessions":
		format := argv[len(argv)-1]
		var lines []string
		for name, s := range f.sessions {
			n := "0"
			if s.attached {
				n = "1"
			}
			if s.tmuxID == "" {
				s.tmuxID = "$" + strconv.Itoa(f.next)
				f.next++
			}
			lines = append(lines, strings.NewReplacer("#{session_attached}", n, "#{session_name}", name, "#{session_id}", s.tmuxID, "#{pid}", fakePid).Replace(format))
		}
		sort.Strings(lines)
		return []byte(strings.Join(lines, "\n")), nil
	case "show-options":
		if _, s := bySession(argv[3]); s != nil && s.id != "" {
			return []byte(s.id + "\n"), nil
		}
		return nil, nil
	case "new-session":
		if _, taken := f.sessions[argv[4]]; taken {
			return nil, errors.New("duplicate session")
		}
		sid := "$" + strconv.Itoa(f.next)
		f.next++
		f.sessions[argv[4]] = &ft2Session{tmuxID: sid}
		return []byte(sid + " " + fakePid + "\n"), nil
	case "kill-session":
		if name, _ := bySession(argv[3]); name != "" {
			delete(f.sessions, name)
		}
	case "set-option":
		if argv[4] != "@lab-term-id" {
			return nil, nil
		}
		if f.failID {
			return nil, errors.New("tmux command failed")
		}
		_, s := bySession(argv[3])
		if s == nil {
			return nil, errors.New("no such session")
		}
		s.id = argv[5]
	case "display-message":
		if _, s := bySession(argv[4]); s != nil {
			return []byte(fakePid + " " + s.tmuxID + " " + s.id + "\n"), nil
		}
		return []byte(fakePid + " \n"), nil
	}
	return nil, nil
}

func (f *ft2Tmux) ran(command, option string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c[1] == command && (option == "" || len(c) > 4 && c[4] == option) {
			n++
		}
	}
	return n
}

func ft2Manager(t *testing.T, f *ft2Tmux) *Manager {
	t.Helper()
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: f.run})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestFT2ValidID(t *testing.T) {
	for _, id := range []string{"abcdefghijklmnop", strings.Repeat("A", 64), "a-b_c-d_e-f_g-h_"} {
		if !ValidID(id) {
			t.Fatal("refused", id)
		}
	}
	for _, id := range []string{"", "abcdefghijklmno", strings.Repeat("A", 65), "abcdefghijklmno=", "abcdefghijklmno ", "abcdefghijklmnop\n", "ab/defghijklmnop"} {
		if ValidID(id) {
			t.Fatal("accepted", id)
		}
	}
}

// The id is made at creation, stored on the session by exact name, and the
// same id comes back in every list after.
func TestFT2CreateGivesAStableID(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	s, err := m.CreateShell(context.Background(), "")
	if err != nil || s.Name != "lab-term-1" || !ValidID(s.ID) {
		t.Fatal(s, err)
	}
	want := []string{"/fake/tmux", "set-option", "-t", "$0", "@lab-term-id", s.ID} // FT2c: by session id
	found := false
	for _, c := range f.calls {
		found = found || reflect.DeepEqual(c, want)
	}
	if !found {
		t.Fatalf("id not stored on the session: %q", f.calls)
	}
	for range 3 {
		list, err := m.List(context.Background())
		if err != nil || !reflect.DeepEqual(list, []Shell{{Name: "lab-term-1", ID: s.ID, Session: "$0", Server: fakePid}}) {
			t.Fatal(list, err)
		}
	}
	got, ok := m.Lookup(context.Background(), "lab-term-1")
	if !ok || got.ID != s.ID {
		t.Fatal("lookup", got, ok)
	}
	if f.ran("set-option", "@lab-term-id") != 1 {
		t.Fatal("the id was set again")
	}
}

// The list asks tmux for the count, the id and the name, in that order.
func TestFT2ListFormat(t *testing.T) {
	f := newFT2Tmux()
	if _, err := ft2Manager(t, f).List(context.Background()); err != nil {
		t.Fatal(err)
	}
	// FT2c: the name last, after fields that cannot hold a space (review
	// 201 F3); ids are read per session (show-options).
	want := []string{"/fake/tmux", "list-sessions", "-F", "#{session_attached} #{session_id} #{pid} #{session_name}"}
	if !reflect.DeepEqual(f.calls[0], want) {
		t.Fatalf("list argv %q", f.calls[0])
	}
}

// Ids are never reused: not by a second shell, and not by a shell of the same
// name after the first ended or the tmux server restarted.
func TestFT2IDsAreNeverReused(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	seen := map[string]bool{}
	note := func(s Shell, err error) {
		t.Helper()
		if err != nil || !ValidID(s.ID) || seen[s.ID] {
			t.Fatal("reused or bad id", s, err)
		}
		seen[s.ID] = true
	}
	note(m.CreateShell(context.Background(), ""))
	note(m.CreateShell(context.Background(), ""))
	if err := m.End(context.Background(), "lab-term-1", ""); err != nil {
		t.Fatal(err)
	}
	note(m.CreateShell(context.Background(), "lab-term-1"))
	f.mu.Lock()
	f.sessions = map[string]*ft2Session{} // the tmux server restarted
	f.mu.Unlock()
	note(m.CreateShell(context.Background(), "lab-term-1"))
	note(m.CreateShell(context.Background(), "lab-term-2"))
}

// A shell with no id (made before FT2, or by hand) gets one the first time
// it is listed, and keeps it.
func TestFT2ListGivesAnIDOnce(t *testing.T) {
	f := newFT2Tmux()
	f.sessions["lab-term-3"] = &ft2Session{attached: true}
	m := ft2Manager(t, f)
	list, err := m.List(context.Background())
	if err != nil || len(list) != 1 || list[0].Name != "lab-term-3" || !list[0].Attached || !ValidID(list[0].ID) {
		t.Fatal(list, err)
	}
	again, err := m.List(context.Background())
	if err != nil || !reflect.DeepEqual(again, list) {
		t.Fatal("the id changed", list, again, err)
	}
	if f.ran("set-option", "@lab-term-id") != 1 {
		t.Fatal("set-option ran", f.ran("set-option", "@lab-term-id"), "times")
	}
}

// An id that is not valid, or that a second session also holds (an option
// set by hand, or a global one), is replaced; the first holder, in name
// order, keeps its own.
func TestFT2InvalidOrSharedIDsAreReplaced(t *testing.T) {
	f := newFT2Tmux()
	shared := strings.Repeat("s", 20)
	f.sessions["lab-term-1"] = &ft2Session{id: shared}
	f.sessions["lab-term-2"] = &ft2Session{id: shared}
	f.sessions["lab-term-3"] = &ft2Session{id: "short"}
	list, err := ft2Manager(t, f).List(context.Background())
	if err != nil || len(list) != 3 {
		t.Fatal(list, err)
	}
	if list[0].ID != shared || list[1].ID == shared || !ValidID(list[1].ID) || !ValidID(list[2].ID) || list[1].ID == list[2].ID {
		t.Fatal(list)
	}
}

// An id that cannot be stored is never made up: the shell is left out until
// a later list can store one.
func TestFT2ShellWithoutAStorableIDIsLeftOut(t *testing.T) {
	f := newFT2Tmux()
	f.sessions["lab-term-1"] = &ft2Session{}
	f.sessions["lab-term-2"] = &ft2Session{id: strings.Repeat("k", 24)}
	f.failID = true
	m := ft2Manager(t, f)
	list, err := m.List(context.Background())
	if err != nil || len(list) != 1 || list[0].Name != "lab-term-2" || list[0].ID != strings.Repeat("k", 24) {
		t.Fatal(list, err)
	}
	if _, ok := m.Lookup(context.Background(), "lab-term-1"); ok {
		t.Fatal("a shell with no id was found")
	}
	f.failID = false
	if list, _ := m.List(context.Background()); len(list) != 2 {
		t.Fatal(list)
	}
}

// A new shell whose id cannot be stored is ended again and Create fails, so
// no shell is ever answered with an id it does not hold.
func TestFT2CreateWithoutAStorableIDFails(t *testing.T) {
	f := newFT2Tmux()
	f.failID = true
	m := ft2Manager(t, f)
	if s, err := m.CreateShell(context.Background(), ""); err == nil || s.ID != "" {
		t.Fatal("created without an id", s, err)
	}
	if len(f.sessions) != 0 || f.ran("kill-session", "") != 1 {
		t.Fatal("the shell was left behind", f.sessions)
	}
	if f.ran("set-option", "status-left-length") != 0 {
		t.Fatal("a failed shell was widened")
	}
}

// Lines in an older form, or with extra fields, are not placed. FT2c's form
// is "<count> <session id> <server pid> <name>" (written here as FT2b's,
// which fake_ft2c_test.go turns into it).
func TestFT2ListPlacesOnlyThreeFields(t *testing.T) {
	id := strings.Repeat("i", 20)
	f := &h5tTmux{list: "0 lab-term-1\n1 $2 " + id + " $2 lab-term-2\n0 $3 " + id + "x $3 lab-term-3 x\n0 a b lab-term-4\n0 " + id + " lab-term-5\n0 $6 x lab-term-6\n0 $7 0 lab-term-7"}
	list, err := h5tManager(t, f).List(context.Background())
	if err != nil || !reflect.DeepEqual(list, []Shell{{Name: "lab-term-2", ID: id, Session: "$2", Attached: true, Server: fakePid}}) {
		t.Fatal(list, err)
	}
}
