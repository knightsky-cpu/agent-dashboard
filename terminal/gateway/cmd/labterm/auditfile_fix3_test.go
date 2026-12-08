package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// Review 181 F1: a rotation must never lose or cut a committed line. There is
// no audit.log.next and no O_TRUNC: audit.log is renamed to audit.log.1 and a
// new audit.log is opened for append. If that open fails, audit.log.1 is named
// audit.log again and the next line over the cap tries the whole rotation
// again; if naming it back fails too, lines go on to the same handle and each
// write retries only the open.

// fix3Seams makes the first opens and the first renames back to audit.log
// fail, and records every flag the rotation opens with.
type fix3Seams struct {
	path               string
	opens, renames     int // failures still to give
	flags              []int
	names              []string
	failedOpens, backs int
}

func (s *fix3Seams) install(a *auditFile) {
	a.open = func(name string, flag int, perm os.FileMode) (*os.File, error) {
		s.flags = append(s.flags, flag)
		s.names = append(s.names, name)
		if s.opens > 0 {
			s.opens--
			s.failedOpens++
			return nil, &os.PathError{Op: "open", Path: name, Err: syscall.EMFILE}
		}
		return os.OpenFile(name, flag, perm)
	}
	a.rename = func(from, to string) error {
		if to == s.path && s.renames > 0 {
			s.renames--
			s.backs++
			return &os.LinkError{Op: "rename", Old: from, New: to, Err: syscall.EIO}
		}
		return os.Rename(from, to)
	}
}

func fix3Write(t *testing.T, a *auditFile, i int) {
	t.Helper()
	if n, err := a.Write([]byte(fix2Text(i))); n != fix2Line || err != nil {
		t.Fatal(i, n, err)
	}
	if _, err := os.Stat(a.path + ".next"); err == nil {
		t.Fatal("audit.log.next exists after line", i)
	}
}

// fix3Lines is fix2Lines for a moment when audit.log may be missing.
func fix3Lines(t *testing.T, path string, from, to int) {
	t.Helper()
	old, _ := os.ReadFile(path + ".1")
	now, _ := os.ReadFile(path)
	var want strings.Builder
	for i := from; i <= to; i++ {
		want.WriteString(fix2Text(i))
	}
	if got := string(old) + string(now); got != want.String() {
		t.Fatalf("lines %d..%d: got %q", from, to, got)
	}
}

// No rotation ever truncates or writes a file other than audit.log.
func TestFix3RotationNeverTruncates(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	file, err := openAuditFile(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	seams := &fix3Seams{path: path, opens: 1}
	seams.install(file)
	for i := 1; i <= 60; i++ {
		fix3Write(t, file, i)
	}
	if len(seams.flags) < 2 || seams.failedOpens != 1 {
		t.Fatal("rotations opened", len(seams.flags), "files")
	}
	for i, flag := range seams.flags {
		if flag&os.O_TRUNC != 0 || flag != os.O_WRONLY|os.O_APPEND|os.O_CREATE || seams.names[i] != path {
			t.Fatalf("open %d: %s with flags %#x", i, filepath.Base(seams.names[i]), flag)
		}
	}
	old, _ := os.ReadFile(path + ".1")
	now, _ := os.ReadFile(path)
	fix2Lines(t, path, 60-(len(old)+len(now))/fix2Line+1, 60)
	assertOnlyAuditFiles(t, dir)
}

// A failed open whose naming back also fails keeps every line: they go on to
// audit.log.1 through the same handle, and each write retries only the open.
// A gateway that stops then (cleanly or by a crash) and starts again loses
// none of them either, at any stage.
func TestFix3FailedOpenAndNamingBackKeepEveryLine(t *testing.T) {
	for _, stage := range []struct {
		name string
		at   int // the last line before the restart
	}{
		{"restart while the open still fails", 7},
		{"restart after the open succeeds", 9},
	} {
		for _, crash := range []bool{false, true} {
			name := stage.name + ", clean close"
			if crash {
				name = stage.name + ", crash"
			}
			t.Run(name, func(t *testing.T) {
				dir := privateDir(t)
				path := filepath.Join(dir, "audit.log")
				const limit = 100
				file, err := openAuditFile(path, limit)
				if err != nil {
					t.Fatal(err)
				}
				for i := 1; i <= 5; i++ { // audit.log is now at the cap
					fix3Write(t, file, i)
				}
				seams := &fix3Seams{path: path, opens: 2, renames: 2}
				seams.install(file)
				for i := 6; i <= stage.at; i++ {
					fix3Write(t, file, i)
					if i == 6 {
						// Nothing named audit.log is left: its lines and this
						// one are all in audit.log.1.
						if _, err := os.Stat(path); err == nil && seams.backs > 0 {
							t.Fatal("audit.log exists although naming it back failed")
						}
					}
				}
				if seams.failedOpens != 2 {
					t.Fatal("failed opens", seams.failedOpens)
				}
				// No line is lost before the restart.
				fix3Lines(t, path, 1, stage.at)
				if crash {
					// The handle is simply dropped, as a crash leaves it.
					t.Cleanup(func() { file.file.Close() })
				} else if err := file.Close(); err != nil {
					t.Fatal(err)
				}
				file, err = openAuditFile(path, limit)
				if err != nil {
					t.Fatal(err)
				}
				defer file.Close()
				// Until the next rotation every committed line is kept.
				last := stage.at
				for size := int64(stage.at-7) * fix2Line; size+fix2Line <= limit; size += fix2Line {
					last++
					fix3Write(t, file, last)
				}
				fix2Lines(t, path, 1, last)
				// Rotation then goes on as before.
				for i := last + 1; i <= 500; i++ {
					fix3Write(t, file, i)
					fix2Caps(t, path, limit)
				}
				old, _ := os.ReadFile(path + ".1")
				now, _ := os.ReadFile(path)
				first := 500 - (len(old)+len(now))/fix2Line + 1
				fix2Lines(t, path, first, 500)
				if first < 500-2*limit/fix2Line {
					t.Fatal("old lines kept past the cap: from", first)
				}
				assertOnlyAuditFiles(t, dir)
			})
		}
	}
}

// Starting up opens audit.log for append and never truncates it, also when
// audit.log is missing and audit.log.1 holds the newest lines.
func TestFix3StartKeepsBothFiles(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	if err := os.WriteFile(path+".1", []byte(fix2Text(1)+fix2Text(2)), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := openAuditFile(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	fix3Write(t, file, 3)
	file.Close()
	file, err = openAuditFile(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	fix3Write(t, file, 4)
	fix2Lines(t, path, 1, 4)
}
