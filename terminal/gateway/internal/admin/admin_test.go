package admin

import (
	"bufio"
	"errors"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agents"
)

// Unix socket paths have a short length limit, so each test works inside its
// own temporary directory through a relative name.
func inTempDir(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
}

func skipDenied(t *testing.T, err error) {
	t.Helper()
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies the test's own Unix listener; the lead runs this test")
	}
}

type recorder struct{ calls []string }

func (r *recorder) commands() Commands {
	return Commands{
		Bootstrap: func() (string, error) { r.calls = append(r.calls, "bootstrap"); return "CODE-1", nil },
		Kill:      func() error { r.calls = append(r.calls, "kill"); return nil },
		ClearKill: func() error { r.calls = append(r.calls, "clear-kill"); return nil },
		Reset:     func() error { r.calls = append(r.calls, "reset"); return nil },
		Status:    func() string { r.calls = append(r.calls, "status"); return "devices=1 revoked=0 killed=false" },
	}
}

func TestPeerDecision(t *testing.T) {
	if !allowed(501, 501) || allowed(502, 501) || allowed(0, 501) {
		t.Fatal("only the same uid may use the admin socket")
	}
}

func TestServeAndClient(t *testing.T) {
	inTempDir(t)
	var rec recorder
	s, err := Serve("admin.sock", rec.commands())
	skipDenied(t, err)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	info, err := os.Stat("admin.sock")
	if err != nil || info.Mode().Perm() != 0o600 || info.Mode()&os.ModeSocket == 0 {
		t.Fatal("socket mode", info.Mode(), err)
	}
	for _, c := range []struct{ cmd, want string }{
		{"bootstrap", "CODE-1"}, {"status", "devices=1 revoked=0 killed=false"}, {"kill", "ok"}, {"clear-kill", "ok"}, {"reset", "ok"},
	} {
		got, err := Client("admin.sock", c.cmd)
		if err != nil || got != c.want {
			t.Fatalf("%s: %q %v", c.cmd, got, err)
		}
	}
	if strings.Join(rec.calls, ",") != "bootstrap,status,kill,clear-kill,reset" {
		t.Fatal("calls", rec.calls)
	}
	if _, err := Client("admin.sock", "rm -rf"); err == nil {
		t.Fatal("unknown command accepted")
	}
	// An over-long line is refused without running anything.
	c, err := net.Dial("unix", "admin.sock")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Write([]byte(strings.Repeat("b", 200) + "\n"))
	reply, _ := bufio.NewReader(c).ReadString('\n')
	c.Close()
	if !strings.HasPrefix(reply, "error") || len(rec.calls) != 5 {
		t.Fatal("long line", reply, rec.calls)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat("admin.sock"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("socket left after close")
	}
}

func TestServeRefusesUnsafePlaces(t *testing.T) {
	inTempDir(t)
	if err := os.Mkdir("wide", 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Serve("wide/admin.sock", Commands{}); err == nil {
		t.Fatal("socket in a folder others can read")
	}
	if err := os.Mkdir("safe", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("safe/admin.sock", []byte("not a socket"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Serve("safe/admin.sock", Commands{}); err == nil {
		t.Fatal("replaced a file that is not a socket")
	}
}

func TestPeerCredentials(t *testing.T) {
	inTempDir(t)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: "peer.sock", Net: "unix"})
	skipDenied(t, err)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	_ = listener.SetDeadline(time.Now().Add(time.Second))
	go func() {
		if c, e := net.DialTimeout("unix", "peer.sock", time.Second); e == nil {
			time.Sleep(50 * time.Millisecond)
			c.Close()
		}
	}()
	c, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	uid, err := peerUID(c)
	if errors.Is(err, errNoPeerCredentials) {
		t.Skip("this system has no peer credentials; the folder's 0700 and the socket's 0600 modes guard it")
	}
	if err != nil || uid != uint32(os.Getuid()) {
		t.Fatalf("peer uid %d: %v", uid, err)
	}
}

func agentCommands(calls *[]string) Commands {
	return Commands{
		AgentCode: func() (string, error) { *calls = append(*calls, "agent-code"); return "12345678", nil },
		Agents: func() []string {
			*calls = append(*calls, "agents")
			return []string{"beta online", "error offline"}
		},
		AgentRemove: func(name string) error {
			*calls = append(*calls, "agent-remove "+name)
			if name != "beta" {
				return agents.ErrNotFound
			}
			return nil
		},
	}
}

// The agent commands, decided without a listener.
func TestAgentCommandDecisions(t *testing.T) {
	var calls []string
	c := agentCommands(&calls)
	for _, x := range []struct{ in, want string }{
		{"agent-code", "12345678"},
		{"agents", "beta online\nerror offline"},
		{"agent-remove beta", "ok"},
		{"agent-remove gamma", "error not found"},
		{"agent-remove", "error unknown command"},
		{"agent-remove a b", "error unknown command"},
		{"agent-remove a/b", "error bad request"},
		{"agent-remove " + strings.Repeat("a", 25), "error bad request"},
		{"agent-remove  beta", "error unknown command"},
	} {
		if got := run(c, x.in); got != x.want {
			t.Fatalf("%q: %q want %q", x.in, got, x.want)
		}
	}
	if strings.Join(calls, ",") != "agent-code,agents,agent-remove beta,agent-remove gamma" {
		t.Fatal(calls)
	}
	if got := run(Commands{Agents: func() []string { return nil }}, "agents"); got != "none" {
		t.Fatal("no agents", got)
	}
	for _, cmd := range []string{"agent-code", "agents", "agent-remove beta"} {
		if got := run(Commands{}, cmd); got != "error unavailable" {
			t.Fatal("missing command", cmd, got)
		}
	}
	if got := run(Commands{AgentCode: func() (string, error) { return "", errors.New("x") }}, "agent-code"); got != "error unavailable" {
		t.Fatal(got)
	}
}

func TestAgentCommandsOverSocket(t *testing.T) {
	inTempDir(t)
	var calls []string
	s, err := Serve("admin.sock", agentCommands(&calls))
	skipDenied(t, err)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	// Several lines come back whole, and an agent named "error" is not an error.
	if got, err := Client("admin.sock", "agents"); err != nil || got != "beta online\nerror offline" {
		t.Fatalf("%q %v", got, err)
	}
	if got, err := Client("admin.sock", "agent-remove beta"); err != nil || got != "ok" {
		t.Fatal(got, err)
	}
	if _, err := Client("admin.sock", "agent-remove gamma"); err == nil || err.Error() != "error not found" {
		t.Fatal(err)
	}
}
