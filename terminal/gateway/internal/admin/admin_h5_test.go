package admin

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"

	"agentdashboard/terminal/gateway/internal/agents"
)

// Pass H5a test gaps (lane HA).

// Review 133 R133-4: a peer whose uid is not this user's is refused through
// handle(), and its command never runs.
func TestH5OtherUIDRefusedThroughHandle(t *testing.T) {
	saved := readPeer
	defer func() { readPeer = saved }()
	self := uint32(os.Getuid())
	for _, other := range []uint32{self + 1, 0} {
		if other == self {
			continue
		}
		readPeer = func(*net.UnixConn) (uint32, error) { return other, nil }
		a, b := unixPair(t)
		ran := false
		done := make(chan struct{})
		go func() {
			defer close(done)
			(&Server{}).handle(a, Commands{Status: func() string { ran = true; return "status" }}, self)
		}()
		_, _ = b.Write([]byte("status\n"))
		line, _ := bufio.NewReader(b).ReadString('\n')
		b.Close()
		<-done
		if line != "error forbidden\n" || ran {
			t.Fatalf("uid %d: %q ran=%v", other, line, ran)
		}
	}
	// The same uid is served.
	readPeer = func(*net.UnixConn) (uint32, error) { return self, nil }
	a, b := unixPair(t)
	done := make(chan struct{})
	go func() {
		defer close(done)
		(&Server{}).handle(a, Commands{Status: func() string { return "status" }}, self)
	}()
	_, _ = b.Write([]byte("status\n"))
	line, _ := bufio.NewReader(b).ReadString('\n')
	b.Close()
	<-done
	if line != "status\n" {
		t.Fatalf("own uid: %q", line)
	}
}

// Review 128 F9 and review 167 F5: the socket's folder must be owned by this
// user, whatever its mode. The real ownedByMe is checked, with only the uid it
// compares against replaced.
func TestH5ServeRefusesFolderOwnedByAnother(t *testing.T) {
	inTempDir(t)
	if err := os.Mkdir("safe", 0o700); err != nil {
		t.Fatal(err)
	}
	saved := adminOwner
	t.Cleanup(func() { adminOwner = saved })
	adminOwner = func() int { return os.Getuid() + 1 }
	// The refusal must be the owner check's own, not a sandbox's EPERM.
	if s, err := Serve("safe/admin.sock", Commands{}); err == nil || !strings.Contains(err.Error(), "owned by this user") {
		if s != nil {
			s.Close()
		}
		t.Fatal("a folder owned by another user was not refused by the owner check", err)
	}
	if _, err := os.Lstat("safe/admin.sock"); err == nil {
		t.Fatal("a socket was made in a refused folder")
	}
	info, err := os.Lstat("safe")
	if err != nil {
		t.Fatal(err)
	}
	if ownedByMe(info) {
		t.Fatal("own folder seen as ours under another uid")
	}
	adminOwner = saved
	if !ownedByMe(info) {
		t.Fatal("own folder not recognised")
	}
}

// fakeInfo is a FileInfo with a chosen Sys().
type fakeInfo struct {
	os.FileInfo
	sys any
}

func (f fakeInfo) Sys() any { return f.sys }

// Review 167 F5: ownedByMe compares the file's uid with this user's, and is
// false when the system gives no owner.
func TestH5OwnedByMeDecision(t *testing.T) {
	self := uint32(os.Getuid())
	for _, c := range []struct {
		sys  any
		want bool
	}{
		{&syscall.Stat_t{Uid: self}, true},
		{&syscall.Stat_t{Uid: self + 1}, false},
		{nil, false},
		{"not a stat", false},
	} {
		if got := ownedByMe(fakeInfo{sys: c.sys}); got != c.want {
			t.Fatalf("%v: %v", c.sys, got)
		}
	}
	if self != 0 && ownedByMe(fakeInfo{sys: &syscall.Stat_t{Uid: 0}}) {
		t.Fatal("a root-owned folder seen as ours")
	}
}

// Review 128 F12: only an exact error reply is a failure. A listing whose line
// starts with "error" (an agent may be named so) is an answer.
func TestH5AdminErrorRepliesMatchExactly(t *testing.T) {
	for reply := range errorReplies {
		if _, err := readReply([]byte(reply + "\n")); err == nil || err.Error() != reply {
			t.Fatal("error reply read as success", reply, err)
		}
	}
	for _, line := range []string{"error offline", "errors online", "error", "error forbidden online", "beta online\nerror offline"} {
		got, err := readReply([]byte(line + "\n"))
		if err != nil || got != line {
			t.Fatalf("%q: %q %v", line, got, err)
		}
	}
	for _, bad := range []string{"", "ok", strings.Repeat("a", maxReply) + "\n"} {
		if _, err := readReply([]byte(bad)); err == nil {
			t.Fatalf("bad reply accepted: %d bytes", len(bad))
		}
	}
}

// Lane HT's 145 F6: when agents.json cannot be saved, Remove keeps the agent and
// answers ErrOffline. That is "error unavailable", never "error not found",
// which is kept for an agent the registry does not know.
func TestH5AgentRemoveErrorReplies(t *testing.T) {
	for _, c := range []struct {
		err  error
		want string
	}{
		{nil, "ok"},
		{agents.ErrNotFound, "error not found"},
		{agents.ErrOffline, "error unavailable"},
		{fmt.Errorf("save: %w", agents.ErrOffline), "error unavailable"},
		{agents.ErrBadRequest, "error bad request"},
		{errors.New("something else"), "error unavailable"},
	} {
		got := run(Commands{AgentRemove: func(string) error { return c.err }}, "agent-remove beta")
		if got != c.want {
			t.Fatalf("%v: %q want %q", c.err, got, c.want)
		}
	}
}
