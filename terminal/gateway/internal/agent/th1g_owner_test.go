package agent

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// A hand-edited but valid owner.json must not stop a changing frame from
// being applied and saved.
func TestTH1GChangedFrameSavesWhenFileDiffers(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o, x, other := newKey(t), newKey(t), newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o), ownerOf(x)}))
	if err := saveOwners(dir, []agentproto.OwnerKey{ownerOf(o), ownerOf(x), ownerOf(other)}); err != nil {
		t.Fatal(err)
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o)}))
	want := []agentproto.OwnerKey{ownerOf(o)}
	if a.owner.state != pinHeld {
		t.Fatalf("state %v", a.owner.state)
	}
	if !sameOwnerSet(a.owner.keys, want) {
		t.Fatalf("memory %v", a.owner.keys)
	}
	saved, _ := pinnedFile(t, dir)
	if !sameOwnerSet(saved, want) {
		t.Fatalf("owner.json %v", saved)
	}
	if !a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize refused after the frame saved the next set")
	}
}

// A frame that changes nothing must leave a differing owner.json untouched.
func TestTH1GUnchangedFrameLeavesDifferingFileBytes(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o, other := newKey(t), newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o)}))
	if err := saveOwners(dir, []agentproto.OwnerKey{ownerOf(o), ownerOf(other)}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, ownerFile)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o)}))
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("owner.json rewritten: %s", after)
	}
	if a.authorize(signedAt(t, o, a), "attach", "lab-term-1") {
		t.Fatal("authorize resumed while owner.json still differs")
	}
}
