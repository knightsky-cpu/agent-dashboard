package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// Review 178 F2: a rotation that fails part way must never strand it. One
// failed open (for example EMFILE for a moment) must not leave audit.log
// missing while audit.log.1 grows without bound: the next write tries again,
// no line is lost, and audit.log.1 never holds more than the cap plus one line.

const fix2Line = 20

func fix2Text(i int) string { return fmt.Sprintf("line-%014d\n", i) } // 20 bytes

// fix2Lines reads audit.log.1 then audit.log and checks that together they
// hold lines from..to, in order, each once.
func fix2Lines(t *testing.T, path string, from, to int) {
	t.Helper()
	old, _ := os.ReadFile(path + ".1")
	now, err := os.ReadFile(path)
	if err != nil {
		t.Fatal("audit.log is missing:", err)
	}
	var want strings.Builder
	for i := from; i <= to; i++ {
		want.WriteString(fix2Text(i))
	}
	if got := string(old) + string(now); got != want.String() {
		t.Fatalf("lines %d..%d: got %q", from, to, got)
	}
}

func fix2Caps(t *testing.T, path string, limit int64) {
	t.Helper()
	if info, err := os.Stat(path + ".1"); err == nil && info.Size() > limit+fix2Line {
		t.Fatal("audit.log.1 holds", info.Size(), "bytes")
	}
	if info, err := os.Stat(path); err == nil && info.Size() > limit+fix2Line {
		t.Fatal("audit.log holds", info.Size(), "bytes")
	}
}

func TestFix2FailedOpenNeverStrandsRotation(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	const limit = 100
	file, err := openAuditFile(path, limit)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	write := func(i int) {
		t.Helper()
		if n, err := file.Write([]byte(fix2Text(i))); n != fix2Line || err != nil {
			t.Fatal(i, n, err)
		}
		fix2Caps(t, path, limit)
	}
	for i := 1; i <= 5; i++ { // audit.log is now at the cap
		write(i)
	}
	failed := 0
	file.open = func(name string, flag int, perm os.FileMode) (*os.File, error) {
		if failed == 0 {
			failed++
			return nil, &os.PathError{Op: "open", Path: name, Err: syscall.EMFILE}
		}
		return os.OpenFile(name, flag, perm)
	}
	for i := 6; i <= 10; i++ {
		write(i)
	}
	if failed != 1 {
		t.Fatal("the rotation never opened a file")
	}
	fix2Lines(t, path, 1, 10)
	// Rotation goes on as before: hundreds of lines later both files are
	// within the cap and the newest lines are all there.
	for i := 11; i <= 500; i++ {
		write(i)
	}
	old, _ := os.ReadFile(path + ".1")
	now, _ := os.ReadFile(path)
	first := 500 - (len(old)+len(now))/fix2Line + 1
	fix2Lines(t, path, first, 500)
	if first < 500-2*limit/fix2Line {
		t.Fatal("old lines kept past the cap: from", first)
	}
	assertOnlyAuditFiles(t, dir)
}

// The rotation's open can fail, and then naming audit.log.1 back to
// audit.log can fail too. Lines then go on to audit.log.1 through the same
// handle and each write retries the open; once it opens, audit.log is named
// again and rotation goes on. (FT1c, review 181 F1: adapted from the FT1b
// test of naming audit.log.next, which no longer exists.)
func TestFix2FailedNamingNeverStrandsRotation(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	const limit = 100
	file, err := openAuditFile(path, limit)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	write := func(i int) {
		t.Helper()
		if n, err := file.Write([]byte(fix2Text(i))); n != fix2Line || err != nil {
			t.Fatal(i, n, err)
		}
	}
	for i := 1; i <= 5; i++ {
		write(i)
		fix2Caps(t, path, limit)
	}
	opens, failed := 0, 0
	file.open = func(name string, flag int, perm os.FileMode) (*os.File, error) {
		if opens < 2 {
			opens++
			return nil, &os.PathError{Op: "open", Path: name, Err: syscall.EMFILE}
		}
		return os.OpenFile(name, flag, perm)
	}
	file.rename = func(from, to string) error {
		if to == path && failed < 2 {
			failed++
			return &os.LinkError{Op: "rename", Old: from, New: to, Err: syscall.EIO}
		}
		return os.Rename(from, to)
	}
	write(6) // rotates; the open and the naming back fail
	write(7) // the open fails again
	if _, err := os.Stat(path); err == nil {
		t.Fatal("the seam did not fail the naming back")
	}
	if b, _ := os.ReadFile(path + ".1"); string(b) != fix2Text(1)+fix2Text(2)+fix2Text(3)+fix2Text(4)+fix2Text(5)+fix2Text(6)+fix2Text(7) {
		t.Fatalf("audit.log.1: %q", b)
	}
	write(8) // opened now
	if opens != 2 || failed != 1 {
		t.Fatal("opens", opens, "renames back", failed)
	}
	fix2Lines(t, path, 1, 8)
	// audit.log.1 holds more than the cap only until the next rotation
	// replaces it, at line 13.
	for i := 9; i <= 500; i++ {
		write(i)
		if i >= 13 {
			fix2Caps(t, path, limit)
		}
	}
	old, _ := os.ReadFile(path + ".1")
	now, _ := os.ReadFile(path)
	fix2Lines(t, path, 500-(len(old)+len(now))/fix2Line+1, 500)
	assertOnlyAuditFiles(t, dir)
}

func assertOnlyAuditFiles(t *testing.T, dir string) {
	t.Helper()
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
		if info, err := e.Info(); err != nil || info.Mode() != 0o600 {
			t.Fatal(e.Name(), err)
		}
	}
	if strings.Join(names, " ") != "audit.log audit.log.1" {
		t.Fatal("files", names)
	}
}
