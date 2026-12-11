package shells

import (
	"context"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Wrong argv, unmanaged names, or removing the cap fails these lifecycle checks.
func TestLifecycle(t *testing.T) {
	var calls [][]string
	// FT2: "<attached> <id> <name>" lines (the id is the @lab-term-id option).
	existing := "1 $10 id-unrelated-0001 $10 unrelated\n0 $1 id-lab-term-1-0001 $1 lab-term-1\n0 $11 id-lab-term-BAD-01 $11 lab-term-BAD\n"
	run := func(ctx context.Context, argv []string, dir string) ([]byte, error) {
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("no command deadline")
		}
		if dir != "/fake-home" {
			t.Fatal("wrong working directory")
		}
		calls = append(calls, append([]string(nil), argv...))
		list, ids := fromFT2b(existing) // FT2c's form (fake_ft2c_test.go)
		out, _ := answer(argv, list, ids, "$90")
		return out, nil
	}
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: run})
	if err != nil {
		t.Fatal(err)
	}
	list, err := m.List(context.Background())
	if err != nil || len(list) != 1 || list[0].Name != "lab-term-1" || list[0].ID != "id-lab-term-1-0001" {
		t.Fatal("filtered list", list, err)
	}
	name, err := m.Create(context.Background(), "")
	if err != nil || name != "lab-term-2" {
		t.Fatal("next name", name, err)
	}
	// FT2: new-session, then the new shell's id, then its status width.
	// FT2c: new-session prints the new session's own id, and the rest name
	// the session by that id, never by name.
	want := []string{"/fake/tmux", "new-session", "-d", "-s", "lab-term-2", "-c", "/fake-home", "-P", "-F", "#{session_id} #{pid}", "--", "/bin/sh", "-l"}
	if !reflect.DeepEqual(calls[len(calls)-3], want) {
		t.Fatalf("create argv=%q", calls[len(calls)-3])
	}
	if id := calls[len(calls)-2]; len(id) != 6 || !reflect.DeepEqual(id[:5], []string{"/fake/tmux", "set-option", "-t", "$90", "@lab-term-id"}) || !ValidID(id[5]) {
		t.Fatalf("id argv=%q", id)
	}
	// The owner saw "[lab-term-" cut off: tmux's default status-left-length is
	// 10. Only the session just created is widened.
	status := []string{"/fake/tmux", "set-option", "-t", "$90", "status-left-length", "48"}
	if !reflect.DeepEqual(calls[len(calls)-1], status) {
		t.Fatalf("status argv=%q", calls[len(calls)-1])
	}
	if err := m.End(context.Background(), "lab-term-1", ""); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(calls[len(calls)-1], []string{"/fake/tmux", "kill-session", "-t", "$1"}) { // FT2c: by session id
		t.Fatal("unsafe end argv")
	}
	for _, bad := range []string{"other", "lab-term-", "lab-term-UP", "lab-term-../x", "lab-term-" + strings.Repeat("a", 33)} {
		n := len(calls)
		if _, err := m.Create(context.Background(), bad); !errors.Is(err, ErrName) {
			t.Fatal("bad name accepted", bad, err)
		}
		if err := m.End(context.Background(), bad, ""); !errors.Is(err, ErrName) {
			t.Fatal("unsafe end", bad, err)
		}
		if len(calls) != n {
			t.Fatal("bad name reached tmux")
		}
	}
	existing = ""
	for i := 1; i <= 8; i++ {
		existing += "0 $" + strconv.Itoa(i) + " id-" + strings.Repeat("a", 16+i) + " $" + strconv.Itoa(i) + " lab-term-" + strings.Repeat("a", i) + "\n"
	}
	if _, err := m.Create(context.Background(), ""); !errors.Is(err, ErrLimit) {
		t.Fatal("ninth shell", err)
	}
}
func TestCommandLimitsAndEmptyServer(t *testing.T) {
	for _, mode := range []string{"timeout", "output", "empty", "failure"} {
		t.Run(mode, func(t *testing.T) {
			m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(ctx context.Context, a []string, d string) ([]byte, error) {
				switch mode {
				case "timeout":
					return nil, context.DeadlineExceeded
				case "output":
					return []byte(strings.Repeat("x", 65537)), nil
				case "empty":
					return nil, &NoServerError{}
				default:
					return nil, errors.New("failed")
				}
			}})
			if err != nil {
				t.Fatal(err)
			}
			list, err := m.List(context.Background())
			if (err == nil) != (mode == "empty") || mode == "empty" && len(list) != 0 {
				t.Fatal("command result", err)
			}
		})
	}
}
func TestConcurrentCreateCap(t *testing.T) {
	var names []string
	m, _ := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		// FT2: each name's id is fixed; FT2c's form (fake_ft2c_test.go).
		var lines []string
		for i, n := range names {
			lines = append(lines, "0 $"+strconv.Itoa(i)+" id-of-"+n+" $"+strconv.Itoa(i)+" "+n)
		}
		list, ids := fromFT2b(strings.Join(lines, "\n"))
		if a[1] == "new-session" {
			names = append(names, a[4])
		}
		out, _ := answer(a, list, ids, "$"+strconv.Itoa(len(names)-1))
		return out, nil
	}})
	var wg sync.WaitGroup
	for range 12 {
		wg.Add(1)
		go func() { defer wg.Done(); _, _ = m.Create(context.Background(), "") }()
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("create stalled")
	}
	if len(names) != 8 {
		t.Fatal("concurrent cap", len(names))
	}
}

// The list reports whether a client is attached, from tmux's own counter.
func TestListReportsAttached(t *testing.T) {
	var lastArgs []string
	run := func(_ context.Context, argv []string, _ string) ([]byte, error) {
		if argv[1] == "list-sessions" {
			lastArgs = append([]string(nil), argv...)
		}
		list, ids := fromFT2b("1 $1 id-lab-term-1-0001 $1 lab-term-1\n0 $2 id-lab-term-2-0001 $2 lab-term-2\n2 $3 id-lab-term-3-0001 $3 lab-term-3\n1 $10 id-unrelated-0001 $10 unrelated\n0 $4 id-lab-term-4-0001 $4 lab-term-4\n")
		out, _ := answer(argv, list, ids, "$90")
		return out, nil
	}
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: run})
	if err != nil {
		t.Fatal(err)
	}
	list, err := m.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []Shell{{Name: "lab-term-1", ID: "id-lab-term-1-0001", Attached: true, Session: "$1", Server: fakePid}, {Name: "lab-term-2", ID: "id-lab-term-2-0001", Attached: false, Session: "$2", Server: fakePid}, {Name: "lab-term-3", ID: "id-lab-term-3-0001", Attached: true, Session: "$3", Server: fakePid}, {Name: "lab-term-4", ID: "id-lab-term-4-0001", Attached: false, Session: "$4", Server: fakePid}}
	if !reflect.DeepEqual(list, want) {
		t.Fatalf("list=%v", list)
	}
	if !reflect.DeepEqual(lastArgs, []string{"/fake/tmux", "list-sessions", "-F", "#{session_attached} #{session_id} #{pid} #{session_name}"}) { // FT2c
		t.Fatalf("list argv=%q", lastArgs)
	}
}

// tmux 3.8 prints control characters in -F output as "_", so a tab separator
// arrived as "lab-term-1_0" and every shell vanished from the list (seen on the
// Macs' Homebrew tmux; tmux 3.6 keeps the tab). This fake fills in whatever
// format it is given and sanitizes like 3.8.
func TestListSurvivesTmux38Formatting(t *testing.T) {
	sessions := []struct {
		name     string
		attached int
	}{{"lab-term-1", 0}, {"lab-term-2", 1}, {"lab-term-1 x", 0}, {"notes", 2}, {" lab-term-3", 0}, {"lab-term-4\u00a0", 0}, {"lab-term-5 ", 1}}
	run := func(_ context.Context, argv []string, _ string) ([]byte, error) {
		// FT2c: each session's id is read by show-options of its session id.
		if argv[1] == "show-options" {
			for _, s := range sessions {
				if argv[3] == "$"+strconv.Itoa(len(s.name))+strconv.Itoa(s.attached) {
					return []byte("id-session-" + strconv.Itoa(len(s.name)) + "-" + strconv.Itoa(s.attached) + "-0001\n"), nil
				}
			}
			return nil, nil
		}
		if argv[1] != "list-sessions" || len(argv) != 4 || argv[2] != "-F" {
			return nil, nil
		}
		var out strings.Builder
		for _, s := range sessions {
			line := strings.NewReplacer("#{session_name}", s.name, "#{session_attached}", strconv.Itoa(s.attached), "#{pid}", fakePid, "#{session_id}", "$"+strconv.Itoa(len(s.name))+strconv.Itoa(s.attached)).Replace(argv[3])
			out.WriteString(strings.Map(func(r rune) rune {
				if r < 0x20 {
					return '_'
				}
				return r
			}, line) + "\n")
		}
		return []byte(out.String()), nil
	}
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: run})
	if err != nil {
		t.Fatal(err)
	}
	list, err := m.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if want := []Shell{{Name: "lab-term-1", ID: "id-session-10-0-0001", Attached: false, Session: "$100", Server: fakePid}, {Name: "lab-term-2", ID: "id-session-10-1-0001", Attached: true, Session: "$101", Server: fakePid}}; !reflect.DeepEqual(list, want) {
		t.Fatalf("list=%v", list)
	}
	if !m.Exists(context.Background(), "lab-term-2") {
		t.Fatal("lab-term-2 not found")
	}
}
