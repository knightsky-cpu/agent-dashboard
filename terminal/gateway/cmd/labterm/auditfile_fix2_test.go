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

// The rotation's last step, naming the new file audit.log, can fail too. Lines
// then go to the new file, audit.log.1 is not written again, and the next
// write names it.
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
		fix2Caps(t, path, limit)
	}
	for i := 1; i <= 5; i++ {
		write(i)
	}
	failed := 0
	file.rename = func(from, to string) error {
		if to == path && failed < 2 {
			failed++
			return &os.LinkError{Op: "rename", Old: from, New: to, Err: syscall.EIO}
		}
		return os.Rename(from, to)
	}
	write(6) // rotates; naming fails
	write(7) // naming fails again
	if _, err := os.Stat(path); err == nil {
		t.Fatal("the seam did not fail the naming")
	}
	write(8) // named now
	if failed != 2 {
		t.Fatal("naming retried", failed, "times")
	}
	fix2Lines(t, path, 1, 8)
	for i := 9; i <= 500; i++ {
		write(i)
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
