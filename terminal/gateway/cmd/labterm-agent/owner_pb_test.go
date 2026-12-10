package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/agent"
)

// PB item 5: labterm-agent repin forgets the pinned owner keys, so the next
// connection pins again. It is run on the machine by its user.
func TestPBRepin(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if err := agent.PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	pin := filepath.Join(dir, "owner.json")
	if err := os.WriteFile(pin, []byte(`{"version":1,"keys":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(dir, "agent.key")
	if err := os.WriteFile(keyFile, []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	if code := run(context.Background(), []string{"repin", "--state-dir", dir}, strings.NewReader(""), &out, &errOut); code != 0 || !strings.Contains(out.String(), "pin") || errOut.Len() != 0 {
		t.Fatalf("repin: exit %d stdout %q stderr %q", code, out.String(), errOut.String())
	}
	if _, err := os.Lstat(pin); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("owner.json still there")
	}
	if b, _ := os.ReadFile(keyFile); string(b) != "kept" {
		t.Fatal("repin touched the agent key")
	}
	// Nothing pinned: still fine.
	if code := run(context.Background(), []string{"repin", "--state-dir", dir}, strings.NewReader(""), &out, &errOut); code != 0 {
		t.Fatal("repin with nothing pinned", code)
	}
	// Bad arguments are usage errors; a missing folder is an error.
	for _, args := range [][]string{{"repin", "--state-dir", "relative"}, {"repin", "--state-dir", dir, "extra"}, {"repin", "--hub", "https://hub.invalid", "--state-dir", dir}} {
		if code := run(context.Background(), args, strings.NewReader(""), &out, &errOut); code != 2 {
			t.Fatalf("%q: exit %d", args, code)
		}
	}
	errOut.Reset()
	if code := run(context.Background(), []string{"repin", "--state-dir", filepath.Join(dir, "missing")}, strings.NewReader(""), &out, &errOut); code != 1 || !strings.HasPrefix(errOut.String(), "labterm-agent: ") {
		t.Fatalf("missing folder: exit %d stderr %q", code, errOut.String())
	}
}
