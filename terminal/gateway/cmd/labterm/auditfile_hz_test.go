package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// HZ FT-184 F7 (M15): openLocked sizes the new handle from the file itself. An
// audit.log that already holds lines past the cap is not counted as empty: the
// very next line rotates it, and the size the handle counts from is the size
// on disk.
func TestHZOpenLockedSizesFromTheFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "audit.log")
	old, err := os.OpenFile(filepath.Join(dir, "old"), os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	existing := strings.Repeat("x", 99) + "\n"
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}
	a := &auditFile{path: path, limit: 120, file: old}
	a.mu.Lock()
	ok := a.openLocked()
	a.mu.Unlock()
	if !ok || a.size != int64(len(existing)) {
		t.Fatalf("opened=%v size=%d, want %d", ok, a.size, len(existing))
	}
	// The old handle was closed and the new one is the current file.
	if _, err := old.Write([]byte("x")); err == nil {
		t.Fatal("the previous handle was left open")
	}
	// A line that takes the existing file past the cap rotates it first.
	line := strings.Repeat("y", 29) + "\n"
	if n, err := a.Write([]byte(line)); err != nil || n != len(line) {
		t.Fatal(n, err)
	}
	if got, err := os.ReadFile(path + ".1"); err != nil || string(got) != existing {
		t.Fatalf("audit.log.1 = %q, %v", got, err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != line {
		t.Fatalf("audit.log = %q, %v", got, err)
	}
	if a.size != int64(len(line)) {
		t.Fatalf("size after rotation = %d", a.size)
	}
	_ = a.Close()
}
