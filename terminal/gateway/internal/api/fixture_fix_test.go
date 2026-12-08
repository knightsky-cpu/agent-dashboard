package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/device"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/webauthn"
	"agentdashboard/terminal/gateway/internal/wsterm"
)

// lockedLog is an audit writer the test may read while server goroutines write.
type lockedLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *lockedLog) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(b)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func (l *lockedLog) count(kind string) int {
	return strings.Count(l.String(), `"kind":"`+kind+`"`)
}

// setupLogged is setup with the audit log written to out instead of f.audit.
func setupLogged(t *testing.T, out io.Writer) *fixture {
	t.Helper()
	f := &fixture{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), seed: 1}
	log, err := audit.New(out, f.clock, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.table, err = session.New(session.Config{AbsoluteTTL: 24 * time.Hour, IdleTTL: time.Hour, TicketTTL: 30 * time.Second, BootstrapTTL: 10 * time.Minute, BootstrapAttempts: 3, Now: f.clock, AfterFunc: func(time.Duration, func()) session.Timer { return inertTimer{} }, Audit: log})
	if err != nil {
		t.Fatal(err)
	}
	f.devices, err = device.New(device.Config{Sessions: f.table, Now: f.clock, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Audit: log})
	if err != nil {
		t.Fatal(err)
	}
	bridge, _ := wsterm.New(origin, f.table)
	f.table.OnEnd(bridge.End)
	manager, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(context.Context, []string, string) ([]byte, error) { return nil, nil }})
	if err != nil {
		t.Fatal(err)
	}
	f.api, err = New(Config{Host: "alpha.invalid", Machine: "alpha", Sessions: f.table, Devices: f.devices, Bridge: bridge, Shells: manager, Now: f.clock, Start: func(context.Context, []string, term.Options) (wsterm.Terminal, error) { return newEcho(), nil }, Audit: log})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = f.api.Close(ctx)
	})
	return f
}

// setHeartbeat shortens the hub's ping pace for a test.
func (a *API) setHeartbeat(every, within time.Duration) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pingEvery, a.pongWithin = every, within
}

// placesHeld counts the agent handshake places held, from every source.
func (a *API) placesHeld() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := 0
	for _, held := range a.handshakes {
		n += held
	}
	return n
}

func (f *fixture) jsonOf(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(w.Code, w.Body.String(), err)
	}
	return out
}
