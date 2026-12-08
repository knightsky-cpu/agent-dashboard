package api

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Review 128 F12: assets are read through os.OpenRoot. A file swapped for a
// symlink after the walk checked it can never pull in a file from outside.
func TestH5AssetSwappedForOutsideLinkIsNeverRead(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "index.html"), "<!doctype html>")
	writeFile(t, filepath.Join(web, "app.mjs"), "export const x = 1;")
	writeFile(t, filepath.Join(web, "vendor", "lib.mjs"), "export const y = 2;")
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "secret.mjs"), "outside-secret")
	writeFile(t, filepath.Join(outside, "lib.mjs"), "outside-secret")
	for _, c := range []struct{ name, swap, target string }{
		{"file", "app.mjs", filepath.Join(outside, "secret.mjs")},
		{"folder", "vendor", outside},
	} {
		t.Run(c.name, func(t *testing.T) {
			defer func() { assetChecked = nil }()
			assetChecked = func(rel string) {
				if rel == "." {
					return
				}
				if rel != c.swap && !strings.HasPrefix(rel, c.swap+"/") {
					return
				}
				assetChecked = nil
				path := filepath.Join(web, c.swap)
				if err := os.RemoveAll(path); err != nil {
					t.Error(err)
					return
				}
				if err := os.Symlink(c.target, path); err != nil {
					t.Error(err)
					return
				}
			}
			assets, err := loadAssets(web)
			for _, a := range assets {
				if bytes.Contains(a.body, []byte("outside-secret")) {
					t.Fatal("a file outside the page folder was read")
				}
			}
			if err == nil {
				t.Fatal("a page folder that changed under the walk was accepted")
			}
		})
		// Put the folder back for the next case.
		os.Remove(filepath.Join(web, c.swap))
		writeFile(t, filepath.Join(web, "app.mjs"), "export const x = 1;")
		writeFile(t, filepath.Join(web, "vendor", "lib.mjs"), "export const y = 2;")
	}
}

// Review 128 F8: hidden files and folders are skipped, symlinked folders are not
// followed, and the size and count caps hold at their exact bounds.
func TestH5AssetSkipRules(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "index.html"), "<!doctype html>")
	writeFile(t, filepath.Join(web, ".hidden.mjs"), "hidden")
	writeFile(t, filepath.Join(web, ".git", "app.mjs"), "hidden folder")
	writeFile(t, filepath.Join(web, "vendor", ".cache", "x.mjs"), "hidden subfolder")
	writeFile(t, filepath.Join(web, "vendor", "ok.mjs"), "ok")
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "lib.mjs"), "outside")
	if err := os.Symlink(outside, filepath.Join(web, "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(web, "vendor", "linked")); err != nil {
		t.Fatal(err)
	}
	assets, err := loadAssets(web)
	if err != nil {
		t.Fatal(err)
	}
	if len(assets) != 2 || string(assets["/assets/vendor/ok.mjs"].body) != "ok" || string(assets["/"].body) != "<!doctype html>" {
		var names []string
		for k := range assets {
			names = append(names, k)
		}
		t.Fatal("served", names)
	}
}

func TestH5AssetSizeCap(t *testing.T) {
	for _, c := range []struct {
		size int
		ok   bool
	}{{maxAssetBytes, true}, {maxAssetBytes + 1, false}} {
		web := t.TempDir()
		writeFile(t, filepath.Join(web, "big.mjs"), strings.Repeat("a", c.size))
		assets, err := loadAssets(web)
		if (err == nil) != c.ok {
			t.Fatalf("size %d: %v", c.size, err)
		}
		if c.ok && len(assets["/assets/big.mjs"].body) != c.size {
			t.Fatalf("size %d not served whole", c.size)
		}
	}
}

func TestH5AssetCountCap(t *testing.T) {
	// The page itself ("/") counts: at most maxAssets routes in all.
	for _, c := range []struct {
		files int
		ok    bool
	}{{maxAssets - 1, true}, {maxAssets, false}} {
		web := t.TempDir()
		for i := range c.files {
			writeFile(t, filepath.Join(web, fmt.Sprintf("f%03d.mjs", i)), "x")
		}
		assets, err := loadAssets(web)
		if (err == nil) != c.ok || (c.ok && len(assets) != maxAssets) {
			t.Fatalf("%d files: %d assets, %v", c.files, len(assets), err)
		}
	}
}

// The folder opened is the folder checked: one swapped for a link between the
// check and the open is refused.
func TestH5WebFolderSwappedAfterCheckRefused(t *testing.T) {
	parent := t.TempDir()
	web := filepath.Join(parent, "web")
	writeFile(t, filepath.Join(web, "index.html"), "<!doctype html>")
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "index.html"), "outside-secret")
	defer func() { assetChecked = nil }()
	assetChecked = func(rel string) {
		if rel != "." {
			return
		}
		assetChecked = nil
		if err := os.Rename(web, filepath.Join(parent, "moved")); err != nil {
			t.Error(err)
			return
		}
		if err := os.Symlink(outside, web); err != nil {
			t.Error(err)
			return
		}
	}
	assets, err := loadAssets(web)
	if err == nil || bytes.Contains(assets["/"].body, []byte("outside-secret")) {
		t.Fatal("a folder swapped after its check was read", err)
	}
}

// A file swapped for a FIFO after its check is refused, without blocking.
func TestH5AssetSwappedForFIFORefused(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "app.mjs"), "x")
	defer func() { assetChecked = nil }()
	assetChecked = func(rel string) {
		if rel != "app.mjs" {
			return
		}
		assetChecked = nil
		path := filepath.Join(web, rel)
		if err := os.Remove(path); err != nil {
			t.Error(err)
			return
		}
		if err := syscall.Mkfifo(path, 0o600); err != nil {
			t.Error(err)
			return
		}
	}
	done := make(chan error, 1)
	go func() { _, err := loadAssets(web); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a FIFO was read as a page file")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("reading a FIFO blocked")
	}
}
