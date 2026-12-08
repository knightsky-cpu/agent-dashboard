package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Reviews 142 F6 and 144 M3 (moved to lane HA by the lead): loadState opens the
// state file with O_NOFOLLOW and checks the open descriptor with fstat. A
// symlink or FIFO swapped in at the final path is refused without reading
// through it.

// swapAtLoad replaces path with what make builds, as loadState starts. The
// hook runs on loadState's goroutine, so it reports with t.Error, not t.Fatal.
func swapAtLoad(t *testing.T, make func(path string) error) {
	t.Helper()
	t.Cleanup(func() { stateChecked = nil })
	stateChecked = func(path string) {
		stateChecked = nil
		if err := os.Remove(path); err != nil {
			t.Error(err)
			return
		}
		if err := make(path); err != nil {
			t.Error(err)
		}
	}
}

func goodState(t *testing.T) string {
	t.Helper()
	dir := privateDir(t)
	path := filepath.Join(dir, "devices.json")
	if err := saveState(path, []byte(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	return path
}

// loadWithin runs loadState and fails the test if it blocks.
func loadWithin(t *testing.T, path string) ([]byte, error) {
	t.Helper()
	type result struct {
		b   []byte
		err error
	}
	done := make(chan result, 1)
	go func() { b, err := loadState(path); done <- result{b, err} }()
	select {
	case r := <-done:
		return r.b, r.err
	case <-time.After(5 * time.Second):
		t.Fatal("loadState blocked")
		return nil, nil
	}
}

func TestH5StateFileSwappedForSymlinkRefused(t *testing.T) {
	path := goodState(t)
	outside := filepath.Join(privateDir(t), "x.json")
	if err := os.WriteFile(outside, []byte(`{"outside":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	swapAtLoad(t, func(p string) error { return os.Symlink(outside, p) })
	b, err := loadWithin(t, path)
	if err == nil || strings.Contains(string(b), "outside") {
		t.Fatalf("a symlink swapped in was read: %q %v", b, err)
	}
}

func TestH5StateFileSwappedForFIFORefused(t *testing.T) {
	path := goodState(t)
	swapAtLoad(t, func(p string) error { return syscall.Mkfifo(p, 0o600) })
	if _, err := loadWithin(t, path); err == nil {
		t.Fatal("a FIFO was read as the state file")
	}
}

func TestH5StateFileChecks(t *testing.T) {
	// A missing file is a fresh start; a good one is read whole.
	if b, err := loadWithin(t, filepath.Join(privateDir(t), "devices.json")); b != nil || err != nil {
		t.Fatal("missing", b, err)
	}
	path := goodState(t)
	if b, err := loadWithin(t, path); err != nil || string(b) != `{"version":1}` {
		t.Fatal("good", string(b), err)
	}
	// The mode is exactly the one saveState writes.
	for _, mode := range []os.FileMode{0o640, 0o604, 0o400, 0o700, 0o200} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		if _, err := loadWithin(t, path); err == nil {
			t.Fatalf("mode %o accepted", mode)
		}
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	// Owned by another user.
	saved := stateOwner
	t.Cleanup(func() { stateOwner = saved })
	stateOwner = func() int { return os.Getuid() + 1 }
	_, err := loadWithin(t, path)
	stateOwner = saved
	if err == nil {
		t.Fatal("a file owned by another user was accepted")
	}
	// Not a regular file: a directory, a FIFO, a dangling symlink.
	dir := privateDir(t)
	folder := filepath.Join(dir, "folder.json")
	if err := os.Mkdir(folder, 0o600); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(dir, "fifo.json")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(dir, "dangling.json")
	if err := os.Symlink(filepath.Join(dir, "absent.json"), dangling); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{folder, fifo, dangling} {
		if _, err := loadWithin(t, p); err == nil {
			t.Fatal("accepted", filepath.Base(p))
		}
	}
	// A FIFO whose writer holds a whole state document is still refused.
	held, err := os.OpenFile(fifo, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if _, err := held.Write([]byte(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	if b, err := loadWithin(t, fifo); err == nil || len(b) != 0 {
		t.Fatal("a FIFO's content was read", string(b))
	}
	// An empty file is damage.
	empty := filepath.Join(dir, "empty.json")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadWithin(t, empty); err == nil {
		t.Fatal("empty file accepted")
	}
}

// The checks are on the open file, not the path: a file renamed over the path
// after the open neither changes what is read nor what is checked.
func TestH5StateFileCheckedOnTheOpenFile(t *testing.T) {
	path := goodState(t)
	wide := filepath.Join(filepath.Dir(path), "wide.json")
	if err := os.WriteFile(wide, []byte(`{"wide":1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wide, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stateOpened = nil })
	stateOpened = func(p string) {
		stateOpened = nil
		if err := os.Rename(wide, p); err != nil {
			t.Error(err)
		}
	}
	b, err := loadWithin(t, path)
	if err != nil || string(b) != `{"version":1}` {
		t.Fatalf("read %q, %v", b, err)
	}
}

// Review 167 N1: the mode is exactly the one saveState writes, so a special
// bit (setuid, setgid or sticky) beside 0600 is refused too.
func TestH5StateFileSpecialBitsRefused(t *testing.T) {
	tried := 0
	for _, bit := range []os.FileMode{os.ModeSetuid, os.ModeSetgid, os.ModeSticky} {
		path := goodState(t)
		if err := os.Chmod(path, 0o600|bit); err != nil {
			continue
		}
		if info, err := os.Lstat(path); err != nil || info.Mode()&bit == 0 {
			continue // this system dropped the bit for an unprivileged owner
		}
		tried++
		if _, err := loadWithin(t, path); err == nil {
			t.Fatalf("mode 0600|%v accepted", bit)
		}
	}
	if tried == 0 {
		t.Skip("no special bit could be set here")
	}
}
