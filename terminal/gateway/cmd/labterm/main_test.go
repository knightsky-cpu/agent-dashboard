package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
)

func TestServeFlags(t *testing.T) {
	good := []string{"--listen", "127.0.0.1:8796", "--host", "alpha.invalid:8443", "--state-dir", "/s", "--web", "/w", "--machine", "Alpha"}
	c, err := parseServe(good)
	if err != nil || c.listen != "127.0.0.1:8796" || c.host != "alpha.invalid:8443" || c.stateDir != "/s" || c.web != "/w" || c.machine != "Alpha" {
		t.Fatal("good flags", c, err)
	}
	if _, err := parseServe([]string{"--listen", "[::1]:8796", "--host", "alpha.invalid", "--state-dir", "/s"}); err != nil {
		t.Fatal("IPv6 loopback", err)
	}
	for _, listen := range []string{"0.0.0.0:8796", "100.64.0.1:8796", "localhost:8796", ":8796", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:x", "[::]:8796"} {
		if _, err := parseServe([]string{"--listen", listen, "--host", "alpha.invalid", "--state-dir", "/s"}); err == nil {
			t.Fatal("non-loopback or bad listen accepted", listen)
		}
	}
	for _, host := range []string{"", "https://alpha.invalid", "alpha.invalid/x", "alpha invalid", "user@alpha.invalid"} {
		if _, err := parseServe([]string{"--listen", "127.0.0.1:8796", "--host", host, "--state-dir", "/s"}); err == nil {
			t.Fatal("bad host accepted", host)
		}
	}
	if _, err := parseServe([]string{"--listen", "127.0.0.1:8796", "--host", "alpha.invalid", "--state-dir", "relative"}); err == nil {
		t.Fatal("relative state dir accepted")
	}
	if _, err := parseServe([]string{"--listen", "127.0.0.1:8796", "--host", "alpha.invalid", "--state-dir", "/s", "extra"}); err == nil {
		t.Fatal("stray argument accepted")
	}
}

func TestStateDir(t *testing.T) {
	root := t.TempDir()
	fresh := filepath.Join(root, "new", "state")
	if err := prepareStateDir(fresh); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(fresh); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatal("created mode", info.Mode(), err)
	}
	if err := prepareStateDir(fresh); err != nil {
		t.Fatal("existing private dir refused", err)
	}
	wide := filepath.Join(root, "wide")
	if err := os.Mkdir(wide, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := prepareStateDir(wide); err == nil || !strings.Contains(err.Error(), "0700") {
		t.Fatal("wide state dir accepted", err)
	}
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareStateDir(file); err == nil {
		t.Fatal("file accepted as state dir")
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(fresh, link); err != nil {
		t.Fatal(err)
	}
	if err := prepareStateDir(link); err == nil {
		t.Fatal("symlink accepted as state dir")
	}
}

func TestAdminArgs(t *testing.T) {
	cmd, dir, err := parseAdmin([]string{"bootstrap", "--state-dir", "/s"})
	if err != nil || cmd != "bootstrap" || dir != "/s" {
		t.Fatal(cmd, dir, err)
	}
	if _, _, err := parseAdmin([]string{"rm"}); err == nil {
		t.Fatal("unknown admin command accepted")
	}
	if _, dir, err := parseAdmin([]string{"status"}); err != nil || !filepath.IsAbs(dir) || filepath.Base(dir) != "labterm" {
		t.Fatal("default state dir", dir, err)
	}
}

// Review 128 F3: a trailing slash must not let the state folder be a symlink,
// and serve's paths are cleaned before use.
func TestStateDirSymlinkWithTrailingSlash(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{link + "/", link + "/."} {
		if err := prepareStateDir(dir); err == nil {
			t.Fatalf("%q: symlinked state dir accepted", dir)
		}
	}
	c, err := parseServe([]string{"--listen", "127.0.0.1:8796", "--host", "alpha.invalid:8443", "--state-dir", link + "/", "--web", root + "/web/"})
	if err != nil || c.stateDir != link || c.web != root+"/web" {
		t.Fatalf("paths not cleaned: %q %q %v", c.stateDir, c.web, err)
	}
}

// Pass W7: the device state file is written atomically, owner-only, and read
// back only from a regular 0600 file this user owns (never through a symlink).
func TestDeviceStateFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "devices.json")
	if b, err := loadState(path); err != nil || b != nil {
		t.Fatal("missing file must mean no saved state", b, err)
	}
	if err := saveState(path, []byte(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(path); err != nil || info.Mode().Perm() != 0o600 || !info.Mode().IsRegular() {
		t.Fatal("state file mode", info, err)
	}
	if err := saveState(path, []byte(`{"version":1,"devices":[]}`)); err != nil {
		t.Fatal(err)
	}
	if b, err := loadState(path); err != nil || string(b) != `{"version":1,"devices":[]}` {
		t.Fatal("round trip", string(b), err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatal("temporary files left behind", entries)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadState(path); err == nil {
		t.Fatal("a state file others can read was accepted")
	}
	os.Remove(path)
	outside := filepath.Join(t.TempDir(), "x.json")
	if err := os.WriteFile(outside, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, path); err != nil {
		t.Fatal(err)
	}
	if _, err := loadState(path); err == nil {
		t.Fatal("a symlinked state file was accepted")
	}
}

// Review 142 F1: an existing empty state file is refused, not read as "no devices".
func TestEmptyStateFileRefused(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "devices.json")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadState(path); err == nil {
		t.Fatal("empty state file accepted")
	}
}

func TestAgentAdminArgs(t *testing.T) {
	for _, c := range []struct {
		args []string
		cmd  string
	}{
		{[]string{"agent-code", "--state-dir", "/s"}, "agent-code"},
		{[]string{"agents"}, "agents"},
		{[]string{"agent-remove", "beta", "--state-dir", "/s"}, "agent-remove beta"},
		{[]string{"agent-remove", "Beta-2"}, "agent-remove Beta-2"},
	} {
		cmd, _, err := parseAdmin(c.args)
		if err != nil || cmd != c.cmd {
			t.Fatal(c.args, cmd, err)
		}
	}
	for _, bad := range [][]string{{"agent-remove"}, {"agent-remove", "a b"}, {"agent-remove", "a/b"}, {"agent-remove", "--state-dir", "/s"}, {"agent-remove", "beta", "gamma"}, {"agents", "beta"}} {
		if _, _, err := parseAdmin(bad); err == nil {
			t.Fatal("accepted", bad)
		}
	}
}

func agentKey(t *testing.T) *ecdsa.PrivateKey {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func enrollAgent(t *testing.T, reg *agents.Registry, machine string) {
	t.Helper()
	k := agentKey(t)
	code, _ := reg.NewCode()
	ch, err := reg.BeginEnroll(code, machine, agentproto.MarshalPublic(&k.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	m, _ := agentproto.Message(agentproto.Enroll, "https://hub.invalid", machine, ch, "")
	sig, _ := agentproto.Sign(k, m)
	if err := reg.FinishEnroll(ch, sig); err != nil {
		t.Fatal(err)
	}
}

// T4: the enrolled agents live in agents.json beside devices.json, under the same rules.
func TestAgentsStateFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	var log strings.Builder
	reg, err := openAgents(dir, "https://hub.invalid", "hub", nil, nil, &log)
	if err != nil || len(reg.Machines()) != 0 {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(dir, "agents.json")); !os.IsNotExist(err) {
		t.Fatal("an empty registry wrote a file")
	}
	enrollAgent(t, reg, "beta")
	info, err := os.Lstat(filepath.Join(dir, "agents.json"))
	if err != nil || info.Mode().Perm() != 0o600 || !info.Mode().IsRegular() {
		t.Fatal("agents.json mode", err)
	}
	again, err := openAgents(dir, "https://hub.invalid", "hub", nil, nil, &log)
	if err != nil || len(again.Machines()) != 1 || again.Machines()[0].Name != "beta" {
		t.Fatal("restore", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatal("temporary files left behind", entries)
	}
	// Damaged, empty, too open or symlinked: refused at start.
	path := filepath.Join(dir, "agents.json")
	good, _ := os.ReadFile(path)
	for name, prepare := range map[string]func(){
		"trailing": func() { os.WriteFile(path, append(bytes.Clone(good), '}'), 0o600) },
		"empty":    func() { os.WriteFile(path, nil, 0o600) },
		"wide":     func() { os.WriteFile(path, good, 0o600); os.Chmod(path, 0o644) },
		"symlink": func() {
			outside := filepath.Join(t.TempDir(), "x.json")
			os.WriteFile(outside, good, 0o600)
			os.Symlink(outside, path)
		},
	} {
		os.Remove(path)
		prepare()
		if _, err := openAgents(dir, "https://hub.invalid", "hub", nil, nil, &log); err == nil {
			t.Fatal("refused file loaded:", name)
		}
	}
}

func TestAgentAdminCommands(t *testing.T) {
	dir := t.TempDir()
	os.Chmod(dir, 0o700)
	killed := false
	reg, err := openAgents(dir, "https://hub.invalid", "hub", func() bool { return killed }, nil, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	c := agentCommands(reg, func() error { killed = true; return nil })
	code, err := c.AgentCode()
	if err != nil || len(code) != 8 {
		t.Fatal(code, err)
	}
	enrollAgent(t, reg, "gamma")
	enrollAgent(t, reg, "beta")
	if got := strings.Join(c.Agents(), "|"); got != "beta offline owner=-|gamma offline owner=-" {
		t.Fatal(got)
	}
	if err := c.AgentRemove("beta"); err != nil {
		t.Fatal(err)
	}
	if err := c.AgentRemove("beta"); err == nil {
		t.Fatal("removed twice")
	}
	if got := strings.Join(c.Agents(), "|"); got != "gamma offline owner=-" {
		t.Fatal(got)
	}
	// Review 145 F3: a code from before the kill switch dies with it, and none
	// is given out while it is on.
	code, _ = c.AgentCode()
	if err := c.Kill(); err != nil {
		t.Fatal(err)
	}
	if !killed {
		t.Fatal("kill not passed on")
	}
	if _, err := reg.BeginEnroll(code, "delta", agentproto.MarshalPublic(&agentKey(t).PublicKey)); err == nil {
		t.Fatal("a code from before the kill switch was accepted")
	}
	if _, err := c.AgentCode(); err == nil {
		t.Fatal("an agent code while killed")
	}
	killed = false
	if _, err := c.AgentCode(); err != nil {
		t.Fatal("no agent code after clear-kill", err)
	}
}
