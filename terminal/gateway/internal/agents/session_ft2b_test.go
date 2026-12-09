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

// Pass FT2b, review 198 F2: the hub hands on only shells with tmux's own
// session id, and its attach names the session the ticket was bound to.

func TestFT2bListNeedsASessionID(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	id := strings.Repeat("a", 20)
	done := make(chan []agentproto.Shell, 1)
	go func() { s, _ := r.List(context.Background(), "alpha"); done <- s }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{{Name: "lab-term-1", ID: id, Session: "$4", Server: "4242"}, {Name: "lab-term-2", ID: id + "b"}, {Name: "lab-term-3", ID: id + "c", Session: "=lab-term-3", Server: "4242"}}})
	if got := <-done; !reflect.DeepEqual(got, []agentproto.Shell{{Name: "lab-term-1", ID: id, Session: "$4", Server: "4242"}}) {
		t.Fatal(got)
	}
}

func TestFT2bOpenStreamNamesTheSession(t *testing.T) {
	r, _, f := connected(t, 200*time.Millisecond)
	go func() { _, _ = r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$4")) }()
	req := f.next(t)
	if req.Type != "attach" || req.Name != "lab-term-1" || req.Session != "$4" || !agentproto.ValidStream(req.Stream) {
		t.Fatalf("%+v", req)
	}
	for _, bad := range []string{"", "lab-term-1", "=lab-term-1", "$4 x"} {
		if _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", bad)); !errors.Is(err, ErrBadRequest) {
			t.Fatal(bad, err)
		}
	}
}
