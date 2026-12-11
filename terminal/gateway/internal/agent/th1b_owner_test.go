package agent

import (
	"crypto/ecdsa"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// TH1b (docs/briefs/th1-terminal-defects.md, TH1-2 and TH1-3): the exact
// owner-key set decides a save, and owner.json is checked on every proof.

// th1bCounterKey is a passkey-kind owner key over pub whose credential id is
// the counter n as 16 bytes.
func th1bCounterKey(pub []byte, n uint64) agentproto.OwnerKey {
	id := make([]byte, 16)
	binary.BigEndian.PutUint64(id[8:], n)
	return agentproto.PasskeyOwner(id, pub)
}

// th1bCollidingPair finds two different passkey keys b and c such that
// {a,b} and {a,c} have the same Fingerprint. It fails loudly if none is
// found within a million candidates.
func th1bCollidingPair(t *testing.T, a agentproto.OwnerKey, pub []byte) (agentproto.OwnerKey, agentproto.OwnerKey) {
	t.Helper()
	seen := map[string]uint64{}
	for n := uint64(1); n <= 1_000_000; n++ {
		f := agentproto.Fingerprint([]agentproto.OwnerKey{a, th1bCounterKey(pub, n)})
		if m, ok := seen[f]; ok {
			return th1bCounterKey(pub, m), th1bCounterKey(pub, n)
		}
		seen[f] = n
	}
	t.Fatal("no fingerprint collision within 1,000,000 candidates")
	return agentproto.OwnerKey{}, agentproto.OwnerKey{}
}

func TestTH1BFingerprintCollisionStillSwapsTheSet(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	ka := newKey(t)
	kp := newKey(t)
	pub := agentproto.MarshalPublic(&kp.PublicKey)
	keyA := ownerOf(ka)
	b, c := th1bCollidingPair(t, keyA, pub)
	if canonical(b) == canonical(c) {
		t.Fatal("collision pair is not two different keys")
	}
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{keyA, b}))
	a.ownersFrame(owners([]agentproto.OwnerKey{keyA, c}, endorse(t, ka, ownerOrigin, c)))
	want := []agentproto.OwnerKey{keyA, c}
	if !sameKeysExact(a.owner.keys, want) {
		t.Fatalf("memory holds %v, want the set with C", a.owner.keys)
	}
	saved, _ := pinnedFile(t, dir)
	if !sameKeysExact(saved, want) {
		t.Fatalf("owner.json holds %v, want the set with C", saved)
	}
}

// sameKeysExact compares canonical keys, not fingerprints.
func sameKeysExact(a, b []agentproto.OwnerKey) bool {
	if len(a) != len(b) {
		return false
	}
	m := map[string]bool{}
	for _, k := range a {
		m[canonical(k)] = true
	}
	for _, k := range b {
		if !m[canonical(k)] {
			return false
		}
	}
	return true
}

// coverage: sameOwnerSet ignores order, treats nil as empty, and compares
// members, not just sizes.
func TestTH1BSameOwnerSet(t *testing.T) {
	x, y, z := ownerOf(newKey(t)), ownerOf(newKey(t)), ownerOf(newKey(t))
	cases := []struct {
		name string
		a, b []agentproto.OwnerKey
		want bool
	}{
		{"nil and empty", nil, []agentproto.OwnerKey{}, true},
		{"same order", []agentproto.OwnerKey{x, y}, []agentproto.OwnerKey{x, y}, true},
		{"other order", []agentproto.OwnerKey{x, y}, []agentproto.OwnerKey{y, x}, true},
		{"one removed", []agentproto.OwnerKey{x, y}, []agentproto.OwnerKey{x}, false},
		{"empty against one", nil, []agentproto.OwnerKey{x}, false},
		{"same size, one member differs", []agentproto.OwnerKey{x, y}, []agentproto.OwnerKey{x, z}, false},
	}
	for _, c := range cases {
		if got := sameOwnerSet(c.a, c.b); got != c.want {
			t.Errorf("%s: sameOwnerSet = %v, want %v", c.name, got, c.want)
		}
	}
}

// th1bPinned is an agent pinned to one fresh owner key by its first frame.
func th1bPinned(t *testing.T) (*Agent, string, *clock, *ecdsa.PrivateKey) {
	t.Helper()
	a, dir, c := ownerAgent(t)
	o := newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o)}))
	return a, dir, c, o
}

func TestTH1BRepinStopsAuthorizeWithoutFrame(t *testing.T) {
	a, dir, _, o := th1bPinned(t)
	if !a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("a pinned owner is refused before repin")
	}
	if err := Repin(dir); err != nil {
		t.Fatal(err)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize still trusts the old keys after repin, with no owners frame")
	}
}

func TestTH1BDamagedFileStopsAuthorize(t *testing.T) {
	a, dir, _, o := th1bPinned(t)
	if err := os.WriteFile(filepath.Join(dir, ownerFile), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize trusts memory over a damaged owner.json")
	}
}

func TestTH1BLooseModeStopsAuthorize(t *testing.T) {
	a, dir, _, o := th1bPinned(t)
	if err := os.Chmod(filepath.Join(dir, ownerFile), 0o644); err != nil {
		t.Fatal(err)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize trusts memory over a 0644 owner.json")
	}
}

func TestTH1BDifferentSetStopsAuthorizeAndKeepsMemory(t *testing.T) {
	a, dir, _, o := th1bPinned(t)
	other := newKey(t)
	// A hand edit that adds a key: valid file, different set.
	if err := saveOwners(dir, []agentproto.OwnerKey{ownerOf(o), ownerOf(other)}); err != nil {
		t.Fatal(err)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize trusts memory although owner.json holds another set")
	}
	if a.authorize(signedAt(t, other, a), "attach", "lab-term-1") {
		t.Fatal("a key adopted from the file mid-connection authorized")
	}
	if !sameOwnerSet(a.owner.keys, []agentproto.OwnerKey{ownerOf(o)}) || a.owner.state != pinHeld {
		t.Fatalf("memory changed: state %v keys %v", a.owner.state, a.owner.keys)
	}
}

// coverage: an untouched owner.json leaves authorize working, again and again.
func TestTH1BUnchangedFileStillAuthorizes(t *testing.T) {
	a, _, _, o := th1bPinned(t)
	for i := 0; i < 3; i++ {
		if !a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
			t.Fatalf("attempt %d refused with owner.json unchanged", i)
		}
	}
}

// Once the file went missing, the denial holds even if the same file comes back.
func TestTH1BDenialSticksAfterFileReturns(t *testing.T) {
	a, dir, _, o := th1bPinned(t)
	if err := Repin(dir); err != nil {
		t.Fatal(err)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize trusts memory after repin")
	}
	if err := saveOwners(dir, []agentproto.OwnerKey{ownerOf(o)}); err != nil {
		t.Fatal(err)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("the file coming back revived trust mid-connection")
	}
	if a.owner.state != pinDenied || a.owner.keys != nil {
		t.Fatalf("state %v keys %v, want denied with no keys", a.owner.state, a.owner.keys)
	}
}

// coverage: an unpinned agent stays unpinned, and the re-check writes nothing.
func TestTH1BUnpinnedStaysUnpinned(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o := newKey(t)
	a.ownersBegin()
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("an unpinned agent authorized")
	}
	if a.owner.state != pinNone {
		t.Fatalf("state %v, want unpinned", a.owner.state)
	}
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("the re-check created owner.json")
	}
}
