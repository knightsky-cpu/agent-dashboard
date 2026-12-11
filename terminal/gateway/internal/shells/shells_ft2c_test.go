package shells

import (
	"context"
	"reflect"
	"strings"
	"testing"
)

// Pass FT2c (review 201 F3, F4), with the fake: the shell's id is read and
// stored by tmux's own session id, and Verify checks server, session and id
// in one query of that session.

func TestFT2cVerify(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	if _, err := m.CreateShell(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	s, ok := m.Lookup(context.Background(), "lab-term-1")
	if !ok || !m.Verify(context.Background(), s) {
		t.Fatal("does not verify", s)
	}
	last := f.calls[len(f.calls)-1]
	if want := []string{"/fake/tmux", "display-message", "-p", "-t", s.Session, "#{pid} #{session_id} #{@lab-term-id}"}; !reflect.DeepEqual(last, want) {
		t.Fatalf("verify argv %q", last)
	}
	for name, bad := range map[string]Shell{
		"another server":  {Name: s.Name, ID: s.ID, Session: s.Session, Server: "4243"},
		"another session": {Name: s.Name, ID: s.ID, Session: "$7", Server: s.Server},
		"another id":      {Name: s.Name, ID: strings.Repeat("z", 24), Session: s.Session, Server: s.Server},
	} {
		if m.Verify(context.Background(), bad) {
			t.Fatal(name, "verified")
		}
	}
	// The session's id must be the bound id exactly, not one that starts
	// with it.
	f.mu.Lock()
	f.sessions["lab-term-1"].id = s.ID + "zz"
	f.mu.Unlock()
	if m.Verify(context.Background(), s) {
		t.Fatal("a longer id verified")
	}
	f.mu.Lock()
	f.sessions["lab-term-1"].id = s.ID
	f.mu.Unlock()
	n := len(f.calls)
	for name, bad := range map[string]Shell{
		"no server":   {ID: s.ID, Session: s.Session},
		"bad server":  {ID: s.ID, Session: s.Session, Server: "12 34"},
		"no session":  {ID: s.ID, Server: s.Server},
		"bad session": {ID: s.ID, Session: "=lab-term-1", Server: s.Server},
		"bad id":      {ID: "short", Session: s.Session, Server: s.Server},
	} {
		if m.Verify(context.Background(), bad) {
			t.Fatal(name, "verified")
		}
	}
	if len(f.calls) != n {
		t.Fatal("tmux was asked about a binding that cannot be valid")
	}
}

func TestFT2cValidServer(t *testing.T) {
	for _, ok := range []string{"1", "4242", "1234567890"} {
		if !ValidServer(ok) {
			t.Fatal(ok)
		}
	}
	for _, bad := range []string{"", "0", "01", "-1", "12345678901", "1 ", "$1", "x"} {
		if ValidServer(bad) {
			t.Fatal(bad)
		}
	}
}

// A lab shell's id is read from its own session, and End kills it by its id.
func TestFT2cIDsAndEndBySessionID(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	if _, err := m.CreateShell(context.Background(), "lab-term-4"); err != nil {
		t.Fatal(err)
	}
	f.calls = nil
	s, ok := m.Lookup(context.Background(), "lab-term-4")
	if !ok {
		t.Fatal("not found")
	}
	if want := []string{"/fake/tmux", "show-options", "-t", s.Session, "-qv", "@lab-term-id"}; !reflect.DeepEqual(f.calls[1], want) {
		t.Fatalf("id argv %q", f.calls[1])
	}
	if err := m.End(context.Background(), "lab-term-4", ""); err != nil {
		t.Fatal(err)
	}
	if want := []string{"/fake/tmux", "kill-session", "-t", s.Session}; !reflect.DeepEqual(f.calls[len(f.calls)-1], want) {
		t.Fatalf("end argv %q", f.calls[len(f.calls)-1])
	}
}

// A shell whose id cannot be read is left out, and nothing is stored on it.
func TestFT2cUnreadableIDLeavesTheShellOut(t *testing.T) {
	f := &h5tTmux{list: "0 $1 " + strings.Repeat("a", 20) + " $1 lab-term-1", fail: map[string]bool{"show-options": true}}
	list, err := h5tManager(t, f).List(context.Background())
	if err != nil || len(list) != 0 || f.ran("set-option") != 0 {
		t.Fatal(list, err, f.calls)
	}
}

// A line whose server pid is not a pid is not a lab shell: it is never
// listed, so it is never given an id or attached.
func TestFT2cListNeedsAServerPid(t *testing.T) {
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, argv []string, _ string) ([]byte, error) {
		switch argv[1] {
		case "list-sessions":
			return []byte("0 $1 4242 lab-term-1\n0 $2 x lab-term-2\n0 $3 0 lab-term-3\n0 $4 -7 lab-term-4\n0 $5  lab-term-5\n"), nil
		case "show-options":
			return []byte("id-of-" + strings.TrimPrefix(argv[3], "$") + "-session-xx\n"), nil
		}
		t.Errorf("unexpected tmux call %q", argv)
		return nil, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	got, err := m.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if want := []Shell{{Name: "lab-term-1", ID: "id-of-1-session-xx", Session: "$1", Server: "4242"}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
}
