package agents

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// PB on the hub's agents registry (docs/briefs/pb-owner-pass.md): attach and
// end carry the owner's pass, proof and tab to the agent; its "unauthorized"
// is ErrUnauthorized; the owners frame goes to each link after ready and on
// every change; the hello's owner status is kept per machine.

var pbAuth = &OwnerAuth{Pass: "pass-statement", Proof: agentproto.OwnerProof{Kind: "devicekey", PublicKey: "A", Signature: "B"}, Tab: agentproto.Tab{Nonce: "n", Ts: 5, Signature: "s"}}

func TestPBEndCarriesTheOwner(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	done := make(chan error, 1)
	go func() { done <- r.EndAs(context.Background(), "alpha", "lab-term-1", "", pbAuth) }()
	req := f.next(t)
	want := agentproto.Frame{Type: "end", ID: req.ID, Name: "lab-term-1", Pass: pbAuth.Pass, Proof: &pbAuth.Proof, Tab: &pbAuth.Tab}
	if !reflect.DeepEqual(req, want) {
		t.Fatalf("end frame %+v", req)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Error: "unauthorized"})
	if err := <-done; !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("unauthorized: %v", err)
	}
	// With no owner, the end goes unsigned (the agent will refuse it).
	go func() { done <- r.EndAs(context.Background(), "alpha", "lab-term-1", "", nil) }()
	req = f.next(t)
	if req.Pass != "" || req.Proof != nil || req.Tab != nil {
		t.Fatalf("unsigned end %+v", req)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestPBAttachCarriesTheOwner(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	bound := agentproto.Shell{Name: "lab-term-1", ID: "id-of-lab-term-1", Session: "$1", Server: "4242"}
	done := make(chan error, 1)
	go func() { _, err := r.OpenStreamAs(context.Background(), "alpha", bound, pbAuth); done <- err }()
	req := f.next(t)
	want := agentproto.Frame{Type: "attach", ID: req.ID, Name: "lab-term-1", Stream: req.Stream, Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Pass: pbAuth.Pass, Proof: &pbAuth.Proof, Tab: &pbAuth.Tab}
	if !reflect.DeepEqual(req, want) {
		t.Fatalf("attach frame %+v", req)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Error: "unauthorized"})
	if err := <-done; !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("unauthorized attach: %v", err)
	}
}

// owned is a changeable owners list for the registry's provider.
type owned struct {
	mu sync.Mutex
	o  agentproto.Owners
}

func (o *owned) get() agentproto.Owners { o.mu.Lock(); defer o.mu.Unlock(); return o.o }
func (o *owned) set(v agentproto.Owners) {
	o.mu.Lock()
	o.o = v
	o.mu.Unlock()
}

func pbKeys(n int) agentproto.Owners {
	o := agentproto.Owners{Keys: []agentproto.OwnerKey{}, Endorsements: []agentproto.Endorsement{}}
	for i := range n {
		o.Keys = append(o.Keys, agentproto.OwnerKey{Kind: "devicekey", PublicKey: string(rune('A' + i))})
	}
	return o
}

func pbConnected(t *testing.T, src *owned) (*Registry, *Link, *fakeLink) {
	t.Helper()
	r, _, _ := newRegistry(t, Config{Owners: src.get, OwnersEvery: 10 * time.Millisecond})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	l, err := connectAs(t, r, "alpha", k, f)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(l.Close)
	return r, l, f
}

func quiet(t *testing.T, f *fakeLink, d time.Duration) {
	t.Helper()
	select {
	case fr := <-f.sentCh:
		t.Fatalf("sent %+v", fr)
	case <-time.After(d):
	}
}

func TestPBOwnersPushed(t *testing.T) {
	src := &owned{o: pbKeys(1)}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	quiet(t, f, 50*time.Millisecond) // nothing before StartOwners (after ready)
	l.StartOwners()
	got := f.next(t)
	if want := (agentproto.Frame{Type: "owners", Owners: &agentproto.Owners{Keys: src.get().Keys, Endorsements: []agentproto.Endorsement{}}}); !reflect.DeepEqual(got, want) {
		t.Fatalf("first owners %+v", got)
	}
	// Unchanged: not sent again.
	quiet(t, f, 60*time.Millisecond)
	src.set(pbKeys(2))
	if got := f.next(t); got.Type != "owners" || len(got.Owners.Keys) != 2 {
		t.Fatalf("changed owners %+v", got)
	}
	// A pinned agent is sent an empty list: its keys are all gone.
	src.set(pbKeys(0))
	if got := f.next(t); got.Type != "owners" || got.Owners == nil || len(got.Owners.Keys) != 0 || got.Owners.Keys == nil {
		t.Fatalf("emptied owners %+v", got)
	}
	l.Close()
	src.set(pbKeys(3))
	quiet(t, f, 60*time.Millisecond)
}

// The lead's addition to choice 4: an agent with no owner.json is never sent
// an empty owners frame; the first one waits until a device exists.
func TestPBNoEmptyFrameToUnpinned(t *testing.T) {
	src := &owned{o: pbKeys(0)}
	_, l, f := pbConnected(t, src)
	l.SetOwner("")
	l.StartOwners()
	quiet(t, f, 60*time.Millisecond)
	src.set(pbKeys(1))
	if got := f.next(t); len(got.Owners.Keys) != 1 {
		t.Fatalf("first owners %+v", got)
	}
	// Once it has pinned, an empty list does go: it removes the keys.
	src.set(pbKeys(0))
	if got := f.next(t); got.Owners == nil || len(got.Owners.Keys) != 0 {
		t.Fatalf("empty after pin %+v", got)
	}
}

func TestPBOwnersSendFailureEndsTheLink(t *testing.T) {
	src := &owned{o: pbKeys(1)}
	r, _, _ := newRegistry(t, Config{Owners: src.get, OwnersEvery: 10 * time.Millisecond})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	ch, _ := Challenge()
	l, err := r.Connect("alpha", ch, signFor(t, k, agentproto.Connect, "alpha", ch, ""), func(context.Context, []byte) error { return errors.New("gone") }, f.hangup)
	if err != nil {
		t.Fatal(err)
	}
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	select {
	case <-l.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("a failed owners write left the link up")
	}
}

func TestPBMachinesReportOwner(t *testing.T) {
	r, l, _ := connected(t, time.Second)
	if m := r.Machines(); len(m) != 1 || m[0].Owner != "" {
		t.Fatalf("before %+v", m)
	}
	l.SetOwner("2:0123abcd")
	if m := r.Machines(); m[0].Owner != "2:0123abcd" || !m[0].Online {
		t.Fatalf("after %+v", m)
	}
	l.Close()
	if m := r.Machines(); m[0].Owner != "" || m[0].Online {
		t.Fatalf("offline %+v", m)
	}
}

// Without an owners provider, StartOwners sends nothing.
func TestPBNoProvider(t *testing.T) {
	_, l, f := connected(t, time.Second)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	quiet(t, f, 50*time.Millisecond)
}
