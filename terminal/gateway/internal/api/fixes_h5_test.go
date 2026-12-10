package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/wsterm"
)

// Pass H5a fixes (docs/briefs/hardening.md, lane HA).

// raw sends one request through the API and returns the whole recorded reply.
func (f *fixture) raw(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var data []byte
	if body != nil {
		data, _ = json.Marshal(body)
	}
	r := httptest.NewRequest(method, origin+path, bytes.NewReader(data))
	r.Header.Set("Origin", origin)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if f.cookie != nil {
		r.AddCookie(f.cookie)
	}
	w := httptest.NewRecorder()
	f.api.ServeHTTP(w, r)
	return w
}

// Review 128 F12: a 204 reply has no body, so it carries no JSON content type.
func TestH5NoContentRepliesCarryNoJSONType(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	w := f.raw(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1"})
	if w.Code != 204 || w.Header().Get("Content-Type") != "" || w.Body.Len() != 0 {
		t.Fatalf("204: %d %q %q", w.Code, w.Header().Get("Content-Type"), w.Body.String())
	}
	// Replies with a body still say JSON.
	w = f.raw(t, "GET", "/api/me", nil)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("200: %d %q", w.Code, w.Header().Get("Content-Type"))
	}
}

// failingRandom serves entropy until fail is set.
type failingRandom struct{ fail atomic.Bool }

func (r *failingRandom) Read(b []byte) (int, error) {
	if r.fail.Load() {
		return 0, errors.New("no entropy")
	}
	for i := range b {
		b[i] = byte(i + 7)
	}
	return len(b), nil
}

// Review 128 F12: MintTicket's refusals keep their own meaning. A session that
// ended is "unauthorized", the ticket cap is "limit", and a server failure is
// "unavailable"; only the cap is a 409.
func TestH5MintTicketErrorsMapToTheirOwnStatus(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	for range 4 {
		f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)
	}
	if got := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 409)["error"]; got != "limit" {
		t.Fatal("cap", got)
	}
	check := func(name string, w *httptest.ResponseRecorder, status int, code string) {
		t.Helper()
		var body map[string]string
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &body) != nil || body["error"] != code {
			t.Fatalf("%s: %d %q", name, w.Code, w.Body.String())
		}
	}
	// A session that ended between the route's check and the mint.
	w := httptest.NewRecorder()
	f.api.mintTicket(w, "no-such-session", "", "lab-term-1", "id-of-lab-term-1", "$1", "4242", nil)
	check("ended session", w, 401, "unauthorized")
	// The session table cannot draw a ticket value.
	random := &failingRandom{}
	table, err := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: 30 * time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 1, Random: random})
	if err != nil {
		t.Fatal(err)
	}
	item, err := table.Create("device-a")
	if err != nil {
		t.Fatal(err)
	}
	random.fail.Store(true)
	f.api.config.Sessions = table
	w = httptest.NewRecorder()
	f.api.mintTicket(w, item.ID, "", "lab-term-1", "id-of-lab-term-1", "$1", "4242", nil)
	check("entropy", w, 503, "unavailable")
	if len(f.api.tickets) != 4 {
		t.Fatal("a refused mint left a binding", len(f.api.tickets))
	}
}

// headerCounter records every WriteHeader that reaches the real writer.
type headerCounter struct {
	http.ResponseWriter
	statuses []int
}

func (h *headerCounter) WriteHeader(status int) {
	h.statuses = append(h.statuses, status)
	h.ResponseWriter.WriteHeader(status)
}

// Review 133 R133-6: jsonErrors sends one status only. A second WriteHeader, or
// one after the body has started, never reaches the writer or adds a body.
func TestH5JSONErrorsWritesOneHeader(t *testing.T) {
	cases := []struct {
		name  string
		steps func(w http.ResponseWriter)
		codes []int
		body  string
	}{
		{"error then error", func(w http.ResponseWriter) {
			http.Error(w, "forbidden", 403)
			w.WriteHeader(500)
			_, _ = w.Write([]byte("late"))
		}, []int{403}, `{"error":"forbidden"}` + "\n"},
		{"success then error", func(w http.ResponseWriter) {
			w.WriteHeader(200)
			_, _ = w.Write([]byte("ok"))
			w.WriteHeader(503)
		}, []int{200}, "ok"},
		{"body then error", func(w http.ResponseWriter) {
			_, _ = w.Write([]byte("ok"))
			http.Error(w, "gone", 404)
		}, []int{200}, "okgone\n"},
	}
	for _, c := range cases {
		inner := &headerCounter{ResponseWriter: httptest.NewRecorder()}
		c.steps(&jsonErrors{ResponseWriter: inner})
		got := inner.ResponseWriter.(*httptest.ResponseRecorder).Body.String()
		// httptest adds the implicit 200 of a bare Write without calling WriteHeader.
		statuses := inner.statuses
		if len(statuses) == 0 {
			statuses = []int{200}
		}
		if len(statuses) != len(c.codes) || statuses[0] != c.codes[0] || got != c.body {
			t.Fatalf("%s: statuses %v body %q", c.name, inner.statuses, got)
		}
	}
}

// Review 133 R133-1: the terminal refuses input once the session's Touch says
// it has ended, even if the bridge's own check passed a moment before. A resize
// is input too: it never starts or resizes a PTY for an ended session.
func TestH5TerminalRefusesInputWhenTouchFails(t *testing.T) {
	var live atomic.Bool
	var started atomic.Int32
	shell := &recorder{done: make(chan struct{})}
	defer shell.Close()
	l := newLazy(context.Background(), []string{"/fake/tmux"}, func(context.Context, []string, term.Options) (wsterm.Terminal, error) {
		started.Add(1)
		return shell, nil
	})
	l.touch = func() bool { return live.Load() }
	if err := l.Resize(24, 80); err == nil || started.Load() != 0 {
		t.Fatal("an ended session started a PTY", err)
	}
	live.Store(true)
	if err := l.Resize(24, 80); err != nil || started.Load() != 1 {
		t.Fatal("live session could not start", err)
	}
	if n, err := l.Write([]byte("live")); err != nil || n != 4 {
		t.Fatal("live input refused", n, err)
	}
	live.Store(false)
	if n, err := l.Write([]byte("late")); err == nil || n != 0 {
		t.Fatal("input written for an ended session", n, err)
	}
	if err := l.Resize(30, 90); err == nil {
		t.Fatal("resize applied for an ended session")
	}
	if shell.got() != "live" {
		t.Fatalf("bytes reached the PTY: %q", shell.got())
	}
}
