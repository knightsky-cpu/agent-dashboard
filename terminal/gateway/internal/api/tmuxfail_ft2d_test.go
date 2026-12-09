package api

import (
	"context"
	"errors"
	"testing"

	"agentdashboard/terminal/gateway/internal/shells"
)

// Pass FT2d: a tmux failure on the hub is the server's own trouble, not a
// refusal of the request. It answers 503 "unavailable", as the same failure
// on an agent's machine already does, so the page retries rather than stops.
// The refusals the page relies on keep their codes.
func TestFT2dTmuxFailuresAreUnavailable(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	failing := false
	m, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		if failing {
			return nil, errors.New("tmux command failed")
		}
		out, _ := namesTmux(a, []string{"lab-term-1"})
		return out, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	f.api.config.Shells = m
	failing = true
	wantCode(t, f.request(t, "POST", "/api/shells", map[string]any{}, 503), "unavailable")
	wantCode(t, f.request(t, "GET", "/api/shells", nil, 503), "unavailable")
	wantCode(t, f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1"}, 503), "unavailable")
	// The page's other codes stay as they were.
	failing = false
	wantCode(t, f.request(t, "POST", "/api/shells", map[string]any{"name": "bad name"}, 400), "bad_request")
	wantCode(t, f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-9"}, 404), "not_found")
}
