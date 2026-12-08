package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Review 147 F12: run never creates the state folder: a missing one means
// the machine is not enrolled. Only enroll makes it.
func TestH5RunDoesNotCreateStateDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "missing", "state")
	var out, errOut bytes.Buffer
	code := run(context.Background(), []string{"run", "--hub", "https://hub.invalid:8443", "--machine", "alpha", "--state-dir", dir}, strings.NewReader(""), &out, &errOut)
	if code != 1 || !strings.Contains(errOut.String(), "enroll") {
		t.Fatalf("exit %d stderr %q", code, errOut.String())
	}
	if _, err := os.Lstat(filepath.Dir(dir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("run created the state folder", err)
	}
}
