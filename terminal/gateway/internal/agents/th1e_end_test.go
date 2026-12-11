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

// TH1-7: the end frame names the shell's id, so an agent ends only the shell
// the page showed.

func TestTH1EEndAsPutsTheIDInTheFrame(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	id := strings.Repeat("e", 24)
	done := make(chan error, 1)
	go func() { done <- r.EndAs(context.Background(), "alpha", "lab-term-1", id, pbAuth) }()
	req := f.next(t)
	want := agentproto.Frame{Type: "end", ID: req.ID, Name: "lab-term-1", ShellID: id, Pass: pbAuth.Pass, Proof: &pbAuth.Proof, Tab: &pbAuth.Tab}
	if !reflect.DeepEqual(req, want) {
		t.Fatalf("end frame %+v", req)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestTH1EEndAsRefusesAnInvalidID(t *testing.T) {
	r, _, f := connected(t, 5*time.Second)
	for _, bad := range []string{"short", strings.Repeat("e", 20) + " x", strings.Repeat("e", 65)} {
		if err := r.EndAs(context.Background(), "alpha", "lab-term-1", bad, nil); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("%q: %v", bad, err)
		}
	}
	select {
	case req := <-f.sentCh:
		t.Fatal("a frame was sent", req)
	default:
	}
}

// Coverage: Registry.End passes no id.
func TestTH1ERegistryEndSendsNoID(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	done := make(chan error, 1)
	go func() { done <- r.End(context.Background(), "alpha", "lab-term-1") }()
	req := f.next(t)
	if req.Type != "end" || req.ShellID != "" {
		t.Fatalf("end frame %+v", req)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
