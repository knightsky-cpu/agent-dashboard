package shells

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Pass FT2c, review 201 F3 and F4, against real tmux. Each test runs its own
// private tmux server on a socket in its own temporary folder (never the
// owner's), and kills it at the end. Without tmux, the tests are skipped.

type realTmux struct {
	m       *Manager
	wrapper string
}

func newRealTmux(t *testing.T) *realTmux {
	t.Helper()
	path, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is not installed: the real-tmux tests need it")
	}
	dir, err := os.MkdirTemp(os.TempDir(), "tx")
	if err != nil {
		t.Fatal(err)
	}
	// A wrapper pins every call, the manager's and attach's alike, to the
	// private server's socket.
	wrapper := dir + "/tmux"
	script := "#!/bin/sh\nunset TMUX\nexec '" + path + "' -S '" + dir + "/s' \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	r := &realTmux{wrapper: wrapper}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = exec.CommandContext(ctx, wrapper, "kill-server").Run()
		_ = os.RemoveAll(dir)
	})
	if r.m, err = New(Config{Tmux: wrapper, Home: dir, LoginShell: "/bin/sh"}); err != nil {
		t.Fatal(err)
	}
	return r
}

// serverGone waits until the private tmux server has gone (FT2d): ending its
// last session makes it exit, a moment later. tmux itself is asked, on the
// test's own socket, until it reports no server there. The server's pid is
// not watched: an exited server can stay an unreaped zombie (review 204 F1).
func (r *realTmux) serverGone(t *testing.T) {
	t.Helper()
	if !noServer(r.wrapper, 5*time.Second) {
		t.Fatal("tmux still reports a server 5 s after its last session ended")
	}
}

// noServer polls "list-sessions" through wrapper, within limit, until tmux
// exits 1 reporting that no server is running on the socket, or that it
// cannot connect to one; it reports whether that came.
func noServer(wrapper string, limit time.Duration) bool {
	for deadline := time.Now().Add(limit); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		out, err := exec.CommandContext(ctx, wrapper, "list-sessions").CombinedOutput()
		cancel()
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 && (strings.HasPrefix(string(out), "no server running on ") || strings.HasPrefix(string(out), "error connecting to ")) {
			return true
		}
	}
	return false
}

// raw runs tmux on the private server; the output's final newline is cut.
// Like Manager.retrying (FT2d), it tries again, up to 3 times and 100 ms
// apart, only when tmux answers that it reached a server as it exited: the
// old server's process can be gone while its socket still takes a client.
func (r *realTmux) raw(t *testing.T, args ...string) string {
	t.Helper()
	for try := 0; ; try++ {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out, err := exec.CommandContext(ctx, r.wrapper, args...).CombinedOutput()
		cancel()
		var exit *exec.ExitError
		exited := errors.As(err, &exit) && exit.ExitCode() == 1 && (string(out) == "server exited unexpectedly\n" || string(out) == "server exited\n")
		if exited && try < 3 {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		if err != nil {
			t.Fatalf("tmux %q: %v %s", args, err, out)
		}
		return strings.TrimSuffix(string(out), "\n")
	}
}

// 198 F4 and 201 F3: a session that is not a lab shell, named so that it
// reads like one ("a $0 lab-term-1"), is never listed, never given an id,
// and never what a lab shell's lookup or attach names; the real lab-term-1
// keeps its id through every list.
func TestFT2cRealNonLabSessionIsNeverTakenForALabShell(t *testing.T) {
	r := newRealTmux(t)
	r.raw(t, "new-session", "-d", "-s", "a $0 lab-term-1", "--", "/bin/sh")
	other := r.raw(t, "list-sessions", "-F", "#{session_id}") // the only session yet
	if !ValidSession(other) {
		t.Fatal("other", other)
	}
	made, err := r.m.CreateShell(context.Background(), "lab-term-1")
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		list, err := r.m.List(context.Background())
		if err != nil || len(list) != 1 || list[0].Name != "lab-term-1" || list[0].ID != made.ID || list[0].Session == other {
			t.Fatalf("list %+v %v (made %+v, other %s)", list, err, made, other)
		}
	}
	got, ok := r.m.Lookup(context.Background(), "lab-term-1")
	if !ok || got.Session == other || got.ID != made.ID {
		t.Fatalf("lookup %+v", got)
	}
	if id := r.raw(t, "show-options", "-t", other, "-qv", "@lab-term-id"); id != "" {
		t.Fatal("the other session was given an id:", id)
	}
	if id := r.raw(t, "show-options", "-t", got.Session, "-qv", "@lab-term-id"); id != made.ID {
		t.Fatal("lab-term-1's id changed:", id)
	}
}

// 201 F4: ending the only shell ends tmux's server; the next shell is "$0"
// again under a new server. A binding to the first can never pass for the
// second, nor for a session that is not a lab shell.
func TestFT2cRealRestartIsNotTheSameShell(t *testing.T) {
	r := newRealTmux(t)
	first, err := r.m.CreateShell(context.Background(), "lab-term-1")
	if err != nil {
		t.Fatal(err)
	}
	bound, ok := r.m.Lookup(context.Background(), "lab-term-1")
	if !ok || !r.m.Verify(context.Background(), bound) || bound.ID != first.ID || !ValidServer(bound.Server) {
		t.Fatalf("binding %+v", bound)
	}
	if err := r.m.End(context.Background(), "lab-term-1", ""); err != nil {
		t.Fatal(err)
	}
	r.serverGone(t) // the race itself is TestFT2dRealCreateRightAfterTheLastShellEnds
	if _, err := r.m.CreateShell(context.Background(), "lab-term-1"); err != nil {
		t.Fatal(err)
	}
	second, ok := r.m.Lookup(context.Background(), "lab-term-1")
	if !ok || second.Session != bound.Session {
		t.Skipf("this tmux gave the new shell %q, not %q: the reuse this test needs did not happen", second.Session, bound.Session)
	}
	if second.Server == bound.Server {
		t.Fatal("the same server pid after the server exited")
	}
	if r.m.Verify(context.Background(), bound) {
		t.Fatal("a binding to the ended shell passed for its replacement")
	}
	if !r.m.Verify(context.Background(), second) {
		t.Fatal("the replacement does not verify")
	}
	if err := r.m.End(context.Background(), "lab-term-1", ""); err != nil {
		t.Fatal(err)
	}
	r.serverGone(t)
	r.raw(t, "new-session", "-d", "-s", "private", "--", "/bin/sh")
	if r.m.Verify(context.Background(), second) || r.m.Verify(context.Background(), bound) {
		t.Fatal("a binding passed for a session that is not a lab shell")
	}
}

// 198 F4 on real tmux: an id set by hand with spaces in it is replaced.
func TestFT2cRealIDWithSpacesIsReplaced(t *testing.T) {
	r := newRealTmux(t)
	made, err := r.m.CreateShell(context.Background(), "lab-term-2")
	if err != nil {
		t.Fatal(err)
	}
	s, _ := r.m.Lookup(context.Background(), "lab-term-2")
	r.raw(t, "set-option", "-t", s.Session, "@lab-term-id", "bad id value")
	got, ok := r.m.Lookup(context.Background(), "lab-term-2")
	if !ok || !ValidID(got.ID) || got.ID == made.ID {
		t.Fatalf("%+v", got)
	}
	if stored := r.raw(t, "show-options", "-t", s.Session, "-qv", "@lab-term-id"); stored != got.ID {
		t.Fatal("stored", stored)
	}
}

// FT2d: a shell made the moment the last one ended, while tmux's old server
// may still be exiting, is made all the same (CreateShell tries again when
// tmux reports that it reached a server as it exited).
func TestFT2dRealCreateRightAfterTheLastShellEnds(t *testing.T) {
	r := newRealTmux(t)
	for i := range 20 {
		if _, err := r.m.CreateShell(context.Background(), "lab-term-1"); err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
		if err := r.m.End(context.Background(), "lab-term-1", ""); err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
	}
}
