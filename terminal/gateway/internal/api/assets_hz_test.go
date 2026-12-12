package api

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// HZ H5-171 (OpenRoot): a folder swapped for a link that leaves the web folder
// after the walk listed it makes OpenRoot fail. That failure refuses the
// start; it is never skipped as if the folder were not there.
func TestHZAssetFolderSwappedForOutsideLinkRefusesTheStart(t *testing.T) {
	web := t.TempDir()
	outside := t.TempDir()
	writeFile(t, filepath.Join(web, "a.mjs"), "ok")
	if err := os.Mkdir(filepath.Join(web, "vendor"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(outside, "secret.mjs"), "hidden-secret")
	defer func() { assetChecked = nil }()
	assetChecked = func(rel string) {
		if rel != "a.mjs" {
			return
		}
		assetChecked = nil
		path := filepath.Join(web, "vendor")
		if err := os.Remove(path); err != nil {
			t.Error(err)
			return
		}
		if err := os.Symlink(outside, path); err != nil {
			t.Error(err)
		}
	}
	assets, err := loadAssets(web)
	for route, a := range assets {
		if strings.Contains(string(a.body), "hidden-secret") {
			t.Fatalf("%s served a file through a link out of the folder", route)
		}
	}
	if err == nil {
		t.Fatal("a folder swapped for a link out of the web folder was accepted")
	}
}

// HZ H5-171 (fstat size guard): a file that grew past the cap after the walk's
// lstat is refused as changed, by the check made on the open handle before any
// byte is read, not by the later bound on the read (that one says "too large").
func TestHZAssetGrownAfterListingIsRefusedBeforeReading(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "a.mjs"), "ok")
	writeFile(t, filepath.Join(web, "b.mjs"), "ok")
	defer func() { assetChecked = nil }()
	assetChecked = func(rel string) {
		if rel != "a.mjs" {
			return
		}
		assetChecked = nil
		if err := os.Truncate(filepath.Join(web, "b.mjs"), maxAssetBytes+1); err != nil {
			t.Error(err)
		}
	}
	_, err := loadAssets(web)
	if err == nil || err.Error() != "web file changed while reading" {
		t.Fatalf("a file grown past the cap: %v", err)
	}
}
