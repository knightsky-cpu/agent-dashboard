package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/audit"
)

// Audit fix gateway-2: audit.log is capped. Past the size limit it is
// rotated, once, to audit.log.1, which the next rotation replaces: the two
// files together never hold much more than twice the limit.
func TestFixAuditLogRotatesOnce(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	// An audit.log already over the cap, from before the fix, is rotated at the first line.
	if err := os.WriteFile(path, bytes.Repeat([]byte("x"), 1000), 0o600); err != nil {
		t.Fatal(err)
	}
	const limit = 400
	file, err := openAuditFile(path, limit)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	log, err := audit.New(file, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 100; i++ {
		if err := log.Record(audit.SessionCreated, "session", "device", audit.SessionRoute, audit.NoReason); err != nil {
			t.Fatal(i, err)
		}
		info, err := os.Stat(path)
		if err != nil || info.Size() > limit {
			t.Fatal(i, "audit.log over the cap", err)
		}
	}
	old, err := os.ReadFile(path + ".1")
	if err != nil || len(old) > limit || bytes.Contains(old, []byte("xxx")) {
		t.Fatal("audit.log.1", len(old), err)
	}
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if strings.Join(names, " ") != "audit.log audit.log.1" {
		t.Fatal("files", names)
	}
	for _, name := range names {
		info, _ := os.Stat(filepath.Join(dir, name))
		if info.Mode() != 0o600 {
			t.Fatal(name, info.Mode())
		}
	}
	// Every line is whole: rotation happens between lines.
	now, _ := os.ReadFile(path)
	for _, b := range [][]byte{old, now} {
		for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			if !strings.HasPrefix(line, "{") || !strings.HasSuffix(line, "}") {
				t.Fatalf("broken line %q", line)
			}
		}
	}
}

// A line longer than the cap is still written whole, to a file of its own.
func TestFixAuditLogKeepsALongLine(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	file, err := openAuditFile(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	for i := 0; i < 3; i++ {
		if n, err := file.Write([]byte("0123456789abcdef\n")); n != 17 || err != nil {
			t.Fatal(n, err)
		}
		// An empty audit.log is never rotated: audit.log.1 keeps its lines.
		if _, err := os.Stat(path + ".1"); i == 0 && err == nil {
			t.Fatal("an empty audit.log was rotated")
		}
	}
	for _, p := range []string{path, path + ".1"} {
		if b, _ := os.ReadFile(p); string(b) != "0123456789abcdef\n" {
			t.Fatalf("%s: %q", filepath.Base(p), b)
		}
	}
}

// A rotation that cannot happen never costs a line: it goes to audit.log.
func TestFixAuditLogRotationFailureKeepsTheLine(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "audit.log")
	// audit.log.1 is a non-empty folder, so nothing can be renamed over it.
	if err := os.MkdirAll(filepath.Join(path+".1", "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	file, err := openAuditFile(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	for i := 0; i < 3; i++ {
		if n, err := file.Write([]byte("0123456789\n")); n != 11 || err != nil {
			t.Fatal(n, err)
		}
	}
	if b, _ := os.ReadFile(path); string(b) != strings.Repeat("0123456789\n", 3) {
		t.Fatalf("%q", b)
	}
}
