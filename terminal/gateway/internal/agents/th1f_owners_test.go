package agents

import (
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// TH1F: coverage of the exact limits and the refused-bytes reset in
// Link.StartOwners. Uses th1aKey, th1aOwners, th1aSize and th1aOpen.

// th1fPadded is one padded key plus e endorsements, whose encoded owners frame
// is exactly want bytes (the padding is the first key's credential id).
func th1fPadded(t *testing.T, e, want int, keysOnly bool) agentproto.Owners {
	t.Helper()
	build := func(n, extra int) agentproto.Owners {
		k := agentproto.OwnerKey{Kind: "passkey", CredentialID: strings.Repeat("p", n), PublicKey: "pub-pad"}
		o := agentproto.Owners{Keys: []agentproto.OwnerKey{k, th1aKey(1)}, Endorsements: []agentproto.Endorsement{}}
		for range e {
			o.Endorsements = append(o.Endorsements, agentproto.Endorsement{Key: k, By: th1aKey(1), Label: "lane" + strings.Repeat("l", extra), Proof: agentproto.OwnerProof{Kind: "devicekey", PublicKey: "p", Signature: "sig"}})
		}
		return o
	}
	size := func(o agentproto.Owners) int {
		if keysOnly {
			o = agentproto.Owners{Keys: o.Keys, Endorsements: []agentproto.Endorsement{}}
		}
		return th1aSize(o)
	}
	// Every endorsement repeats the padded key, so the size grows with the
	// padding at a fixed rate per copy; solve it from two probes.
	s0, s1 := size(build(1, 0)), size(build(101, 0)) // an empty id is omitted, so probe from 1
	rate := (s1 - s0) / 100
	if rate < 1 || (s1-s0)%100 != 0 {
		t.Fatalf("fixture: rate %d", rate)
	}
	s0 -= rate // the formula's size at padding 0
	n, extra := (want-s0)/rate, (want-s0)%rate
	if extra != 0 && e == 0 {
		t.Fatalf("fixture: %d is not reachable", want)
	}
	o := build(n, extra) // the remainder goes into the endorsement's label
	if got := size(o); got != want {
		t.Fatalf("fixture: encoded %d, aimed for %d", got, want)
	}
	return o
}

// A refused frame is remembered only while it stays the same: after a frame
// that fits, the same over-limit frame again is a change and goes keys-only.
func TestTH1FRefusedBytesResetAfterAFrameThatFits(t *testing.T) {
	f1 := th1aOwners(10, 200)
	if th1aSize(f1) <= agentproto.MaxFrame {
		t.Fatal("fixture: F1 fits")
	}
	f2 := th1aOwners(11, 0)
	if th1aSize(f2) > agentproto.MaxFrame {
		t.Fatal("fixture: F2 does not fit")
	}
	src := &owned{o: f1}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	if got := f.next(t); len(got.Owners.Keys) != 10 || len(got.Owners.Endorsements) != 0 {
		t.Fatalf("first: %d keys, %d endorsements", len(got.Owners.Keys), len(got.Owners.Endorsements))
	}
	src.set(f2)
	if got := f.next(t); len(got.Owners.Keys) != 11 {
		t.Fatalf("F2: %d keys", len(got.Owners.Keys))
	}
	src.set(f1)
	got := f.next(t)
	if len(got.Owners.Keys) != 10 || len(got.Owners.Endorsements) != 0 {
		t.Fatalf("F1 again: %d keys, %d endorsements", len(got.Owners.Keys), len(got.Owners.Endorsements))
	}
	th1aOpen(t, l)
}

// A full frame of exactly MaxFrame bytes is sent in full; one byte more goes
// keys-only.
func TestTH1FFullFrameAtTheLimitIsSentInFull(t *testing.T) {
	at := th1fPadded(t, 1, agentproto.MaxFrame, false)
	src := &owned{o: at}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	got := f.next(t)
	if len(got.Owners.Keys) != 2 || len(got.Owners.Endorsements) != 1 {
		t.Fatalf("at the limit: %d keys, %d endorsements", len(got.Owners.Keys), len(got.Owners.Endorsements))
	}
	over := th1fPadded(t, 1, agentproto.MaxFrame+1, false)
	src.set(over)
	got = f.next(t)
	if len(got.Owners.Keys) != 2 || len(got.Owners.Endorsements) != 0 {
		t.Fatalf("one over: %d keys, %d endorsements", len(got.Owners.Keys), len(got.Owners.Endorsements))
	}
	th1aOpen(t, l)
}

// A keys-only frame of exactly MaxFrame bytes is sent; one byte more sends
// nothing and the link stays open.
func TestTH1FKeysOnlyAtTheLimitIsSent(t *testing.T) {
	at := th1fPadded(t, 3, agentproto.MaxFrame, true)
	if th1aSize(at) <= agentproto.MaxFrame {
		t.Fatal("fixture: the full frame fits")
	}
	src := &owned{o: at}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	got := f.next(t)
	if len(got.Owners.Keys) != 2 || len(got.Owners.Endorsements) != 0 {
		t.Fatalf("keys-only at the limit: %d keys, %d endorsements", len(got.Owners.Keys), len(got.Owners.Endorsements))
	}
	over := th1fPadded(t, 3, agentproto.MaxFrame+1, true)
	src.set(over)
	quiet(t, f, 100*time.Millisecond)
	th1aOpen(t, l)
}
