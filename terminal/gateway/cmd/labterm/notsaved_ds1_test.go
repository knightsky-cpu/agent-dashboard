package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/device"
	"agentdashboard/terminal/gateway/internal/shells"
)

// Pass DS1: saveState's errors reach the caller.
func TestDS1SaveStateErrorsPropagate(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "devices.json")
	if err := saveState(path, []byte("{}")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	if err := saveState(path, []byte(`{"x":1}`)); err == nil {
		t.Fatal("a save into a read-only folder reported success")
	}
	if b, _ := os.ReadFile(path); string(b) != "{}" {
		t.Fatal("the old file changed", string(b))
	}
}

// The kill wiring returns the registry's error and still closes the agents.
func TestDS1AgentKillReturnsNotSavedAndStillClosesAgents(t *testing.T) {
	dir := privateDir(t)
	reg, err := openAgents(dir, "https://hub.invalid", "hub", func() bool { return false }, nil, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	ran := false
	c := agentCommands(reg, func() error { ran = true; return device.ErrNotSaved })
	code, err := c.AgentCode()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Kill(); !errors.Is(err, device.ErrNotSaved) || !ran {
		t.Fatalf("kill returned %v (ran %t), want ErrNotSaved", err, ran)
	}
	// CloseAll ran: the code from before the kill no longer enrolls.
	if _, err := reg.BeginEnroll(code, "delta", agentproto.MarshalPublic(&agentKey(t).PublicKey)); err == nil {
		t.Fatal("the agents were not closed after an unsaved kill")
	}
}

// Assembled: kill, clear-kill and reset say not saved while devices.json
// cannot be written, status shows unsaved=1 only then, and nothing else changes.
func TestDS1AssembledNotSaved(t *testing.T) {
	dir := privateDir(t)
	log, err := audit.New(io.Discard, nil, nil)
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
	const clean = "devices=0 revoked=0 passkeys=0 dropped_endorsements=0 killed=false"
	if got := commands.Status(); got != clean {
		t.Fatal(got)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	if err := commands.Kill(); !errors.Is(err, device.ErrNotSaved) {
		t.Fatalf("kill on a read-only folder: %v", err)
	}
	if got := commands.Status(); got != "devices=0 revoked=0 passkeys=0 dropped_endorsements=0 killed=true unsaved=1" {
		t.Fatal(got)
	}
	if err := commands.ClearKill(); err != nil {
		t.Fatalf("clearing back to the saved state: %v", err)
	}
	if got := commands.Status(); got != clean {
		t.Fatal(got)
	}
	if err := commands.Kill(); !errors.Is(err, device.ErrNotSaved) {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := commands.Kill(); err != nil {
		t.Fatalf("kill once the folder is writable: %v", err)
	}
	if got := commands.Status(); !strings.HasSuffix(got, "killed=true") {
		t.Fatal(got)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	if err := commands.ClearKill(); !errors.Is(err, device.ErrNotSaved) {
		t.Fatalf("clear-kill on a read-only folder: %v", err)
	}
	if err := commands.Reset(); !errors.Is(err, device.ErrNotSaved) {
		t.Fatalf("reset on a read-only folder: %v", err)
	}
	if got := commands.Status(); got != clean+" unsaved=1" {
		t.Fatal(got)
	}
}
