package shells

import (
	"context"
	"errors"
	"testing"
)

// TH1-7: End may name the shell's id. A name that now belongs to a newer
// shell is not the shell the caller meant, so an id that does not match ends
// nothing.

func TestTH1EEndRefusesAnotherID(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	ctx := context.Background()
	if _, err := m.CreateShell(ctx, ""); err != nil {
		t.Fatal(err)
	}
	old, _ := m.Lookup(ctx, "lab-term-1")
	if err := m.End(ctx, "lab-term-1", old.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := m.CreateShell(ctx, ""); err != nil {
		t.Fatal(err)
	}
	fresh, _ := m.Lookup(ctx, "lab-term-1")
	if fresh.ID == old.ID {
		t.Fatal("the remade shell kept the old id")
	}
	if err := m.End(ctx, "lab-term-1", old.ID); !errors.Is(err, ErrNotFound) {
		t.Fatal("a stale id ended or failed oddly:", err)
	}
	if _, ok := m.Lookup(ctx, "lab-term-1"); !ok {
		t.Fatal("the newer shell was ended")
	}
	for _, c := range f.calls {
		if c[1] == "kill-session" && c[3] == fresh.Session {
			t.Fatal("tmux was told to kill the newer shell")
		}
	}
}

// Coverage: the matching id ends it, and an empty id keeps the name-only end.
func TestTH1EEndByMatchingOrEmptyID(t *testing.T) {
	f := newFT2Tmux()
	m := ft2Manager(t, f)
	ctx := context.Background()
	for _, useID := range []bool{true, false} {
		if _, err := m.CreateShell(ctx, ""); err != nil {
			t.Fatal(err)
		}
		s, _ := m.Lookup(ctx, "lab-term-1")
		id := ""
		if useID {
			id = s.ID
		}
		if err := m.End(ctx, "lab-term-1", id); err != nil {
			t.Fatal(useID, err)
		}
		if _, ok := m.Lookup(ctx, "lab-term-1"); ok {
			t.Fatal("still there", useID)
		}
	}
}
