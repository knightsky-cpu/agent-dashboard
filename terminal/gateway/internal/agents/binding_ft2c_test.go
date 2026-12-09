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

// Pass FT2c, review 201 F4: the hub asks the agent for exactly the bound
// shell (name, tmux session id, shell id and tmux server pid), and lists
// only shells that carry all four.

func TestFT2cOpenStreamCarriesTheWholeBinding(t *testing.T) {
	r, _, f := connected(t, 200*time.Millisecond)
	bound := ft2cShell("lab-term-1", "$4")
	go func() { _, _ = r.OpenStream(context.Background(), "alpha", bound) }()
	req := f.next(t)
	want := agentproto.Frame{Type: "attach", ID: req.ID, Name: "lab-term-1", Stream: req.Stream, Session: "$4", ShellID: bound.ID, Server: "4242"}
	if !reflect.DeepEqual(req, want) || !agentproto.ValidStream(req.Stream) {
		t.Fatalf("%+v", req)
	}
	for name, bad := range map[string]agentproto.Shell{
		"no id":        {Name: "lab-term-1", Session: "$4", Server: "4242"},
		"bad id":       {Name: "lab-term-1", Session: "$4", ID: "short", Server: "4242"},
		"no server":    {Name: "lab-term-1", Session: "$4", ID: bound.ID},
		"bad server":   {Name: "lab-term-1", Session: "$4", ID: bound.ID, Server: "0"},
		"server words": {Name: "lab-term-1", Session: "$4", ID: bound.ID, Server: "42 x"},
	} {
		if _, err := r.OpenStream(context.Background(), "alpha", bad); !errors.Is(err, ErrBadRequest) {
			t.Fatal(name, err)
		}
	}
}

func TestFT2cListNeedsTheServer(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	id := strings.Repeat("a", 20)
	done := make(chan []agentproto.Shell, 1)
	go func() { s, _ := r.List(context.Background(), "alpha"); done <- s }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{
		{Name: "lab-term-1", ID: id, Session: "$4", Server: "4242"},
		{Name: "lab-term-2", ID: id + "b", Session: "$5"},
		{Name: "lab-term-3", ID: id + "c", Session: "$6", Server: "x"},
	}})
	if got := <-done; !reflect.DeepEqual(got, []agentproto.Shell{{Name: "lab-term-1", ID: id, Session: "$4", Server: "4242"}}) {
		t.Fatal(got)
	}
}
