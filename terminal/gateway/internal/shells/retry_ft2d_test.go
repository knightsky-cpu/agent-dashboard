package shells

import (
	"context"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Pass FT2d: a tmux command started just as the last session ended can reach
// the old server while it exits. The client then fails with exit status 1
// and only "server exited unexpectedly" (tmux's message when it loses the
// server) or "server exited" (when the server shuts it down). The command
// never ran: no server is left to run it. new-session, and the read-only
// list-sessions, are tried again, up to 3 times, 100 ms apart, for exactly
// that answer and nothing else.

// scriptTmux is a fake tmux run through the real run(): it answers as tmux
// does. The first fails calls of the command named in failing print answer
// on stderr and exit with status code.
func scriptTmux(t *testing.T, failing string, fails int, answer string, code int) (*Manager, func() int) {
	t.Helper()
	dir, err := os.MkdirTemp(os.TempDir(), "fx")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	script := `#!/bin/sh
d='` + dir + `'
cmd="$1"
if [ "$cmd" = '` + failing + `' ]; then
	n=$(cat "$d/tries" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$d/tries"
	if [ $n -le ` + strconv.Itoa(fails) + ` ]; then printf '%s' '` + answer + `' >&2; exit ` + strconv.Itoa(code) + `; fi
fi
case "$cmd" in
list-sessions)
	if [ -f "$d/made" ]; then printf '0 $0 4242 lab-term-1\n'; exit 0; fi
	printf 'no server running on /fake/s\n' >&2; exit 1;;
new-session) : > "$d/made"; printf '$0 4242\n'; exit 0;;
set-option|kill-session) exit 0;;
show-options) printf 'id-of-lab-term-1-xxxx\n'; exit 0;;
esac
echo "unexpected $*" >&2; exit 2
`
	if err := os.WriteFile(dir+"/tmux", []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	m, err := New(Config{Tmux: dir + "/tmux", Home: dir, LoginShell: "/bin/sh"})
	if err != nil {
		t.Fatal(err)
	}
	tries := func() int {
		b, _ := os.ReadFile(dir + "/tries")
		n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		return n
	}
	return m, tries
}

func TestFT2dNewSessionIsTriedAgainWhenTheOldServerExits(t *testing.T) {
	for _, answer := range []string{"server exited unexpectedly\n", "server exited\n"} {
		for fails := 1; fails <= 3; fails++ {
			m, tries := scriptTmux(t, "new-session", fails, answer, 1)
			start := time.Now()
			s, err := m.CreateShell(context.Background(), "")
			if err != nil || s.Name != "lab-term-1" || s.Session != "$0" || s.Server != "4242" {
				t.Fatalf("%q x%d: %+v %v", answer, fails, s, err)
			}
			if n := tries(); n != fails+1 {
				t.Fatalf("%q x%d: new-session ran %d times", answer, fails, n)
			}
			if d := time.Since(start); d < time.Duration(fails)*100*time.Millisecond {
				t.Fatalf("%q x%d: tried again after %v, not 100 ms apart", answer, fails, d)
			}
		}
	}
}

func TestFT2dNewSessionGivesUpAfterThreeRetries(t *testing.T) {
	m, tries := scriptTmux(t, "new-session", 10, "server exited unexpectedly\n", 1)
	if _, err := m.CreateShell(context.Background(), ""); err == nil {
		t.Fatal("made a shell")
	}
	if n := tries(); n != 4 {
		t.Fatalf("new-session ran %d times, want 1 and 3 retries", n)
	}
}

// Every other failure is final: another message, more than the message, or
// another exit status.
func TestFT2dOtherFailuresAreNotTriedAgain(t *testing.T) {
	for _, c := range []struct {
		answer string
		code   int
	}{
		{"duplicate session: lab-term-1\n", 1},
		{"server exited unexpectedly\n", 2},
		{"server exited unexpectedly\nand more\n", 1},
		{"lost server\n", 1},
		{"server exited unexpectedly", 1},
		{"[server exited unexpectedly]\n", 1},
		{"", 1},
	} {
		m, tries := scriptTmux(t, "new-session", 10, c.answer, c.code)
		if _, err := m.CreateShell(context.Background(), ""); err == nil {
			t.Fatalf("%q/%d: made a shell", c.answer, c.code)
		}
		if n := tries(); n != 1 {
			t.Fatalf("%q/%d: new-session ran %d times", c.answer, c.code, n)
		}
	}
}

// list-sessions reaches the exiting server the same way; it only reads, so
// it is tried again too, and then finds no server.
func TestFT2dListIsTriedAgainWhenTheOldServerExits(t *testing.T) {
	m, tries := scriptTmux(t, "list-sessions", 1, "server exited unexpectedly\n", 1)
	s, err := m.CreateShell(context.Background(), "")
	if err != nil || s.Name != "lab-term-1" {
		t.Fatal(s, err)
	}
	if n := tries(); n < 2 {
		t.Fatalf("list-sessions ran %d times", n)
	}
}

// A caller that gives up stops the retries at once, in the middle of the
// wait. (tmux answers at once here, so only the wait can be cut short.)
func TestFT2dRetriesStopWithTheCaller(t *testing.T) {
	var tries int
	m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		if a[1] == "list-sessions" {
			return nil, &NoServerError{}
		}
		tries++
		return nil, errServerExited
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := m.CreateShell(ctx, ""); err == nil {
		t.Fatal("made a shell")
	}
	if d := time.Since(start); d > 80*time.Millisecond { // the wait is 100 ms
		t.Fatal("retries went on after the caller gave up:", d)
	}
	if tries != 1 {
		t.Fatalf("new-session ran %d times", tries)
	}
}
