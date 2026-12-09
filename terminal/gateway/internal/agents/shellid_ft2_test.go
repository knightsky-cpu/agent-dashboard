package agents

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// Pass FT2, terminal-web-5: the hub hands on only an agent's shells that
// carry a valid id, and a new shell only with its id.

func TestFT2ListKeepsOnlyShellsWithIDs(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	id := strings.Repeat("a", 20)
	done := make(chan []agentproto.Shell, 1)
	go func() { s, _ := r.List(context.Background(), "alpha"); done <- s }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{{Name: "lab-term-1", ID: id, Session: "$1", Server: "4242"}, {Name: "lab-term-2", Session: "$2", Server: "4242"}, {Name: "lab-term-3", ID: "short", Session: "$3", Server: "4242"}, {Name: "lab-term-4", ID: id + " x", Session: "$4", Server: "4242"}}})
	if got := <-done; !reflect.DeepEqual(got, []agentproto.Shell{{Name: "lab-term-1", ID: id, Session: "$1", Server: "4242"}}) {
		t.Fatal(got)
	}
}

func TestFT2CreateShellNeedsAnID(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	id := strings.Repeat("b", 24)
	type out struct {
		s   agentproto.Shell
		err error
	}
	for _, c := range []struct {
		shellID string
		ok      bool
	}{{id, true}, {"", false}, {"short", false}, {id + "=", false}} {
		done := make(chan out, 1)
		go func() { s, err := r.CreateShell(context.Background(), "alpha", ""); done <- out{s, err} }()
		req := f.next(t)
		if req.Type != "create" || req.ShellID != "" {
			t.Fatal(req)
		}
		l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Name: "lab-term-1", ShellID: c.shellID})
		got := <-done
		if c.ok != (got.err == nil) || c.ok && got.s != (agentproto.Shell{Name: "lab-term-1", ID: id}) || !c.ok && !errors.Is(got.err, ErrOffline) {
			t.Fatal(c, got)
		}
	}
}

func TestFT2LookupGivesTheID(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	id := strings.Repeat("c", 16)
	type out struct {
		s   agentproto.Shell
		ok  bool
		err error
	}
	for _, name := range []string{"lab-term-1", "lab-term-2"} {
		done := make(chan out, 1)
		go func() { s, ok, err := r.Lookup(context.Background(), "alpha", name); done <- out{s, ok, err} }()
		req := f.next(t)
		l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{{Name: "lab-term-1", ID: id, Session: "$1", Server: "4242"}}})
		got := <-done
		if got.err != nil || got.ok != (name == "lab-term-1") || got.ok && got.s.ID != id {
			t.Fatal(name, got)
		}
	}
	if _, _, err := r.Lookup(context.Background(), "alpha", "bad"); !errors.Is(err, ErrBadRequest) {
		t.Fatal(err)
	}
}
