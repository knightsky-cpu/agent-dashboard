package agent

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A missing folder is made 0700; a wide, symlinked or non-directory one is refused.
func TestPrepareStateDir(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "a", "state")
	if err := PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		t.Fatal("new state folder not 0700", info, err)
	}
	if err := PrepareStateDir(dir); err != nil {
		t.Fatal("existing 0700 folder refused", err)
	}
	wide := filepath.Join(base, "wide")
	if err := os.Mkdir(wide, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wide, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := PrepareStateDir(wide); err == nil {
		t.Fatal("0750 state folder accepted")
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{link, link + "/", link + "/."} {
		if err := PrepareStateDir(p); err == nil {
			t.Fatalf("symlinked state folder %q accepted", p)
		}
	}
	file := filepath.Join(base, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := PrepareStateDir(file); err == nil {
		t.Fatal("regular file accepted as state folder")
	}
	if err := PrepareStateDir("relative/state"); err == nil {
		t.Fatal("relative state folder accepted")
	}
}

// The key is made once, stored 0600 as SEC 1 DER, and the same key comes back.
func TestKeyCreatedOnceAndReloaded(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if _, err := LoadKey(dir); !errors.Is(err, ErrNoKey) {
		t.Fatal("missing key not reported as ErrNoKey", err)
	}
	k, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "agent.key")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		t.Fatal("key file not a 0600 regular file", info, err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := x509.ParseECPrivateKey(raw)
	if err != nil || !parsed.Equal(k) || parsed.Curve != elliptic.P256() {
		t.Fatal("key file is not the key's SEC 1 DER", err)
	}
	again, err := LoadOrCreateKey(dir)
	if err != nil || !again.Equal(k) {
		t.Fatal("second run made a new key", err)
	}
	loaded, err := LoadKey(dir)
	if err != nil || !loaded.Equal(k) {
		t.Fatal("LoadKey", err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatal("temporary files left behind", entries)
	}
}

// A wide, symlinked, empty, foreign-curve or damaged key file is refused and never replaced.
func TestKeyFileRefusals(t *testing.T) {
	good, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	goodDER, _ := x509.MarshalECPrivateKey(good)
	other, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	otherDER, _ := x509.MarshalECPrivateKey(other)
	cases := map[string]func(t *testing.T, dir, path string){
		"wide": func(t *testing.T, dir, path string) {
			write(t, path, goodDER, 0o644)
		},
		"group": func(t *testing.T, dir, path string) {
			write(t, path, goodDER, 0o640)
		},
		"empty": func(t *testing.T, dir, path string) {
			write(t, path, nil, 0o600)
		},
		"damaged": func(t *testing.T, dir, path string) {
			write(t, path, []byte("not a key"), 0o600)
		},
		"p384": func(t *testing.T, dir, path string) {
			write(t, path, otherDER, 0o600)
		},
		"symlink": func(t *testing.T, dir, path string) {
			target := filepath.Join(filepath.Dir(dir), "elsewhere.key")
			write(t, target, goodDER, 0o600)
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		},
		"directory": func(t *testing.T, dir, path string) {
			if err := os.Mkdir(path, 0o700); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "state")
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "agent.key")
			setup(t, dir, path)
			before, _ := os.Lstat(path)
			if _, err := LoadKey(dir); err == nil || errors.Is(err, ErrNoKey) {
				t.Fatal("bad key file loaded", err)
			}
			if _, err := LoadOrCreateKey(dir); err == nil {
				t.Fatal("bad key file replaced or used")
			}
			after, _ := os.Lstat(path)
			if before.ModTime() != after.ModTime() || before.Mode() != after.Mode() {
				t.Fatal("bad key file was changed")
			}
		})
	}
}

func write(t *testing.T, path string, b []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, b, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}
