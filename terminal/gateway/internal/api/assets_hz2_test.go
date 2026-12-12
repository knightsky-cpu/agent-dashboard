package api

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// HZ H5-171 round 2: the walk asks each open handle about itself (fstat), not
// the path it was opened by. Each test swaps the path after the open and before
// the stat, through assetStep, so only the handle's own answer lets it pass.

func assetStepOnce(t *testing.T, stage, rel string, fn func()) {
	t.Helper()
	assetStep = func(s, r string) {
		if s != stage || r != rel {
			return
		}
		assetStep = nil
		fn()
	}
	t.Cleanup(func() { assetStep = nil })
}

func mustRename(t *testing.T, from, to string) {
	t.Helper()
	if err := os.Rename(from, to); err != nil {
		t.Fatal(err)
	}
}

// root.Stat(".") answers for the folder opened, not for whatever now sits at
// the web path (a mutant stat'ing the path refuses a start that is sound).
func TestHZAssetRootStatIsTheOpenHandleNotThePath(t *testing.T) {
	base := t.TempDir()
	web := filepath.Join(base, "web")
	writeFile(t, filepath.Join(web, "a.mjs"), "original")
	assetStepOnce(t, "opened", ".", func() {
		mustRename(t, web, filepath.Join(base, "moved"))
		if err := os.Mkdir(web, 0o755); err != nil {
			t.Error(err)
		}
	})
	assets, err := loadAssets(web)
	if err != nil {
		t.Fatalf("a folder moved after it was opened refused the start: %v", err)
	}
	if string(assets["/assets/a.mjs"].body) != "original" {
		t.Fatal("the page was not read from the folder that was checked")
	}
}

// sub.Stat(".") answers for the subfolder opened, not for whatever now sits at
// its name.
func TestHZAssetSubfolderStatIsTheOpenHandleNotTheName(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "vendor", "v.mjs"), "original")
	assetStepOnce(t, "opened", "vendor", func() {
		mustRename(t, filepath.Join(web, "vendor"), filepath.Join(web, "moved"))
		if err := os.Mkdir(filepath.Join(web, "vendor"), 0o755); err != nil {
			t.Error(err)
		}
	})
	assets, err := loadAssets(web)
	if err != nil {
		t.Fatalf("a subfolder moved after it was opened refused the start: %v", err)
	}
	if string(assets["/assets/vendor/v.mjs"].body) != "original" {
		t.Fatal("the subfolder was not read from the folder that was checked")
	}
}

// f.Stat() answers for the file opened, not for whatever now sits at its name.
func TestHZAssetFileStatIsTheOpenHandleNotTheName(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "a.mjs"), "original")
	writeFile(t, filepath.Join(web, ".other"), "other")
	assetStepOnce(t, "opened", "a.mjs", func() {
		mustRename(t, filepath.Join(web, ".other"), filepath.Join(web, "a.mjs"))
	})
	assets, err := loadAssets(web)
	if err != nil {
		t.Fatalf("a file replaced after it was opened refused the start: %v", err)
	}
	if string(assets["/assets/a.mjs"].body) != "original" {
		t.Fatal("the file was not read from the handle that was checked")
	}
}

// The read itself is bounded: a file that grows after its fstat is read for at
// most the cap plus one byte, never to its end. The refusal text is the same
// either way, so the bound shows in how much is allocated.
func TestHZAssetGrownAfterFstatIsReadOnlyToTheCap(t *testing.T) {
	web := t.TempDir()
	p := filepath.Join(web, "a.mjs")
	writeFile(t, p, "ok")
	if err := os.Truncate(p, maxAssetBytes); err != nil {
		t.Fatal(err)
	}
	assetStepOnce(t, "statted", "a.mjs", func() {
		if err := os.Truncate(p, 96<<20); err != nil {
			t.Error(err)
		}
	})
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err := loadAssets(web)
	runtime.ReadMemStats(&after)
	if err == nil || err.Error() != "web file too large" {
		t.Fatalf("a file grown after fstat: %v", err)
	}
	if got := after.TotalAlloc - before.TotalAlloc; got > 48<<20 {
		t.Fatalf("a growing file was read past the cap: %d bytes allocated", got)
	}
}

// An entry that vanishes between the listing and its lstat refuses the start;
// it is not skipped as though it had never been there.
func TestHZAssetEntryVanishedAfterListingRefusesTheStart(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "a.mjs"), "ok")
	writeFile(t, filepath.Join(web, "b.mjs"), "ok")
	assetStepOnce(t, "listed", "b.mjs", func() {
		if err := os.Remove(filepath.Join(web, "b.mjs")); err != nil {
			t.Error(err)
		}
	})
	if _, err := loadAssets(web); err == nil {
		t.Fatal("an entry that vanished after the listing was skipped")
	}
}
