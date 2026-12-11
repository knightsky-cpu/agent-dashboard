package agents

import (
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// TH1-4 layer A: the owners frame never goes over agentproto.MaxFrame. When
// the full frame is too big the keys go alone (removals keep flowing), and
// when even they are too big nothing is sent. The link stays open either way.

// th1aKey is an invented passkey owner key with a long credential id.
func th1aKey(i int) agentproto.OwnerKey {
	return agentproto.OwnerKey{Kind: "passkey", CredentialID: strings.Repeat(string(rune('a'+i%26)), 1300) + string(rune('0'+i/26)), PublicKey: "pub-" + string(rune('a'+i%26))}
}

// th1aOwners has n long keys and e endorsements of the first key by the second.
func th1aOwners(n, e int) agentproto.Owners {
	o := agentproto.Owners{Keys: []agentproto.OwnerKey{}, Endorsements: []agentproto.Endorsement{}}
	for i := range n {
		o.Keys = append(o.Keys, th1aKey(i))
	}
	for range e {
		o.Endorsements = append(o.Endorsements, agentproto.Endorsement{Key: th1aKey(0), By: th1aKey(1), Label: "lane", Proof: agentproto.OwnerProof{Kind: "devicekey", PublicKey: "p", Signature: strings.Repeat("s", 90)}})
	}
	return o
}

func th1aSize(o agentproto.Owners) int {
	return len(agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &o}))
}

func th1aOpen(t *testing.T, l *Link) {
	t.Helper()
	select {
	case <-l.Done():
		t.Fatal("the link was closed")
	case <-time.After(100 * time.Millisecond):
	}
}

func TestTH1AOversizeOwnersSendKeysOnly(t *testing.T) {
	over := th1aOwners(10, 200)
	if n := th1aSize(over); n <= agentproto.MaxFrame || th1aSize(agentproto.Owners{Keys: over.Keys}) > agentproto.MaxFrame {
		t.Fatalf("fixture: full %d", n)
	}
	src := &owned{o: over}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	got := f.next(t)
	if got.Type != "owners" || len(got.Owners.Keys) != 10 || len(got.Owners.Endorsements) != 0 || got.Owners.Endorsements == nil {
		t.Fatalf("keys-only frame: %+v", got.Owners)
	}
	quiet(t, f, 60*time.Millisecond) // the choice is made once per change
	th1aOpen(t, l)
}

func TestTH1AOversizeKeysSendNothing(t *testing.T) {
	over := th1aOwners(60, 0)
	if th1aSize(over) <= agentproto.MaxFrame {
		t.Fatal("fixture: keys fit")
	}
	src := &owned{o: over}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	quiet(t, f, 100*time.Millisecond)
	th1aOpen(t, l)
}

// From an over-limit state, a removal still reaches the agent, and a state
// that fits again is sent in full.
func TestTH1ARemovalFlowsFromAnOverLimitState(t *testing.T) {
	src := &owned{o: th1aOwners(10, 200)}
	_, l, f := pbConnected(t, src)
	l.SetOwner("1:abcdef01")
	l.StartOwners()
	if got := f.next(t); len(got.Owners.Keys) != 10 {
		t.Fatalf("first %+v", got.Owners)
	}
	still := th1aOwners(10, 200)
	removed := still.Keys[9]
	still.Keys = still.Keys[:9]
	src.set(still)
	got := f.next(t)
	if len(got.Owners.Keys) != 9 || len(got.Owners.Endorsements) != 0 {
		t.Fatalf("after the removal: %d keys, %d endorsements", len(got.Owners.Keys), len(got.Owners.Endorsements))
	}
	for _, k := range got.Owners.Keys {
		if k == removed {
			t.Fatal("the removed key is still sent")
		}
	}
	small := th1aOwners(9, 3)
	src.set(small)
	if got := f.next(t); len(got.Owners.Endorsements) != 3 {
		t.Fatalf("a frame that fits was not sent in full: %+v", got.Owners)
	}
}
