package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/shells"
)

func privateDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

// The lead's note on review 128: serve hands its audit log to the API, so the
// gate's refusals are written to audit.log beside the sessions' events.
func TestH5AssembledGatewayAuditsGateRefusals(t *testing.T) {
	dir := privateDir(t)
	var out bytes.Buffer
	log, err := audit.New(&out, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := serveConfig{listen: "127.0.0.1:8796", host: "alpha.invalid", stateDir: dir, machine: "alpha"}
	gateway, commands, err := assemble(c, shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(context.Context, []string, string) ([]byte, error) { return nil, nil }}, log, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = gateway.Close(ctx)
	}()
	r := httptest.NewRequest("GET", "https://alpha.invalid/api/me", nil)
	r.Host = "evil.invalid"
	w := httptest.NewRecorder()
	gateway.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("bad host", w.Code)
	}
	var event struct{ Kind, Reason string }
	if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &event); err != nil || event.Kind != "gate_rejected" || event.Reason != "host" {
		t.Fatalf("audit %q: %v", out.String(), err)
	}
	// The admin commands are wired to the same registry and table.
	if got := commands.Status(); got != "devices=0 revoked=0 passkeys=0 dropped_endorsements=0 killed=false" {
		t.Fatal(got)
	}
	if code, err := commands.Bootstrap(); err != nil || code == "" {
		t.Fatal("bootstrap", err)
	}
	commands.Kill()
	if got := commands.Status(); !strings.HasSuffix(got, "killed=true") {
		t.Fatal(got)
	}
	if _, err := commands.Bootstrap(); err == nil {
		t.Fatal("a code while killed")
	}
	commands.ClearKill()
	if got := commands.Status(); !strings.HasSuffix(got, "killed=false") {
		t.Fatal(got)
	}
	// The kill was saved to devices.json in the state folder.
	if info, err := os.Lstat(filepath.Join(dir, "devices.json")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal("devices.json", err)
	}
}

// Review 128 F11: an existing state folder must be owned by this user, even
// when its mode is private.
func TestH5StateDirOwnerChecked(t *testing.T) {
	dir := privateDir(t)
	if err := prepareStateDir(dir); err != nil {
		t.Fatal("own private folder refused", err)
	}
	saved := stateOwner
	defer func() { stateOwner = saved }()
	stateOwner = func() int { return os.Getuid() + 1 }
	if err := prepareStateDir(dir); err == nil || !strings.Contains(err.Error(), "owned by this user") {
		t.Fatal("a folder owned by another user was accepted", err)
	}
}
