package shells

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// Pass FT2b: review 198 F2 (attach by tmux's own session id) and F4 (an id
// that does not parse is replaced, never dropped).

func TestFT2bValidSession(t *testing.T) {
	for _, s := range []string{"$0", "$7", "$1234567890"} {
		if !ValidSession(s) {
			t.Fatal("refused", s)
		}
	}
	for _, s := range []string{"", "$", "0", "$-1", "$1a", "$12345678901", "=lab-term-1", "$1 ", " $1", "%1", "@1", "$1\n"} {
		if ValidSession(s) {
			t.Fatal("accepted", s)
		}
	}
}

// The list gives each shell tmux's own session id, and Lookup returns it.
func TestFT2bListGivesTheSessionID(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	a, err := m.CreateShell(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	b, err := m.CreateShell(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	got, ok := m.Lookup(context.Background(), "lab-term-2")
	if !ok || got.Session != "$1" || got.ID != b.ID {
		t.Fatal(got, ok, a, b)
	}
}

// Attach names the session by tmux's own id, never by name, and refuses
// anything that is not one.
func TestFT2bAttachSession(t *testing.T) {
	f := &h5tTmux{}
	m := h5tManager(t, f)
	argv, err := m.AttachSession("$4")
	if err != nil || !reflect.DeepEqual(argv, []string{"/fake/tmux", "attach-session", "-t", "$4"}) {
		t.Fatalf("attach argv %q %v", argv, err)
	}
	for _, bad := range []string{"", "lab-term-1", "=lab-term-1", "$x", "$1;kill-server"} {
		if argv, err := m.AttachSession(bad); !errors.Is(err, ErrName) || argv != nil {
			t.Fatalf("attach %q: %q %v", bad, argv, err)
		}
	}
	if len(f.calls) != 0 {
		t.Fatal("AttachSession ran tmux", f.calls)
	}
}

// 198 F4: an id with a space in it (set by hand) is replaced with a fresh
// one; the shell is not dropped.
func TestFT2bIDWithASpaceIsReplaced(t *testing.T) {
	f := newFT2Tmux()
	f.sessions["lab-term-3"] = &ft2Session{id: "bad id value", tmuxID: "$5"}
	f.sessions["lab-term-4"] = &ft2Session{id: "x $6 y", tmuxID: "$6"} // holds its own session id
	m := ft2Manager(t, f)
	list, err := m.List(context.Background())
	if err != nil || len(list) != 2 {
		t.Fatal(list, err)
	}
	for _, s := range list {
		if !ValidID(s.ID) || strings.Contains(s.ID, " ") {
			t.Fatal("not replaced", s)
		}
	}
	if list[0].Session != "$5" || list[1].Session != "$6" {
		t.Fatal(list)
	}
}

// Names stay exact: a session whose name has a space in it, or whose line
// does not carry the same session id twice, is not a shell.
func TestFT2bListStaysStrict(t *testing.T) {
	id := strings.Repeat("i", 20)
	f := &h5tTmux{list: strings.Join([]string{
		"0 $1 " + id + " $1 lab-term-1 x",
		"0 $2 " + id + "a $3 lab-term-2",
		"0 2 " + id + "b 2 lab-term-3",
		"0 $4 " + id + "c $4 lab-term-4",
		"0 $5  $5 lab-term-5",
	}, "\n")}
	list, err := h5tManager(t, f).List(context.Background())
	if err != nil || len(list) != 2 || list[0].Name != "lab-term-4" || list[0].ID != id+"c" || list[1].Name != "lab-term-5" || list[1].Session != "$5" || !ValidID(list[1].ID) {
		t.Fatal(list, err)
	}
}
