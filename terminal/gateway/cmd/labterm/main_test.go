package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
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
