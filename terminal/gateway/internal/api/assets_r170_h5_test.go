package api

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Review 170 F1: a folder swapped for a relative link after the walk listed it
// and before it descends is never walked through: nothing from the link's
// target is served, and the start is refused.
func TestH5AssetFolderSwappedBeforeDescentRefused(t *testing.T) {
	for _, target := range []string{".git", "sub dir"} {
		t.Run(target, func(t *testing.T) {
			web := t.TempDir()
			writeFile(t, filepath.Join(web, "a.mjs"), "ok")
			if err := os.Mkdir(filepath.Join(web, "vendor"), 0o755); err != nil {
				t.Fatal(err)
			}
			writeFile(t, filepath.Join(web, target, "secret.mjs"), "hidden-secret")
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
				if err := os.Symlink(target, path); err != nil {
					t.Error(err)
				}
			}
			assets, err := loadAssets(web)
			for route, a := range assets {
				if strings.Contains(string(a.body), "hidden-secret") {
					t.Fatalf("%s served a file through a folder link", route)
				}
			}
			if err == nil {
				t.Fatal("a folder swapped for a link was accepted")
			}
		})
	}
}

// fifoWithData makes a FIFO at path whose writer, held by the test, has put
// data in it. Reading the held end gets the data back while nothing else has.
func fifoWithData(t *testing.T, path, data string) *os.File {
	t.Helper()
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	held, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { held.Close() })
	if _, err := held.Write([]byte(data)); err != nil {
		t.Fatal(err)
	}
	return held
}

// leftIn reads back n bytes from the held end of a FIFO, or what it can get
// within a second (the held end may not support deadlines).
func leftIn(t *testing.T, held *os.File, n int) string {
	t.Helper()
	got := make(chan []byte, 1)
	go func() { b, _ := io.ReadAll(io.LimitReader(held, int64(n))); got <- b }()
	select {
	case b := <-got:
		return string(b)
	case <-time.After(time.Second):
		return "(nothing left)"
	}
}

// Review 170 F2 and F3: readAsset checks the open file before it reads a byte.
// Even when the walk's own lstat is of the same FIFO (an inode the walk saw,
// or one reused), it is refused at once, and the FIFO's data stays unread.
func TestH5ReadAssetGuardsBeforeReading(t *testing.T) {
	web := t.TempDir()
	path := filepath.Join(web, "p.mjs")
	held := fifoWithData(t, path, "fifo-secret")
	walked, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(web)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	type result struct {
		body []byte
		err  error
	}
	done := make(chan result, 1)
	go func() { b, err := readAsset(root, "p.mjs", walked); done <- result{b, err} }()
	select {
	case r := <-done:
		if r.err == nil || len(r.body) != 0 {
			t.Fatalf("a FIFO was read: %q %v", r.body, r.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("readAsset read before checking (blocked on a FIFO with a writer)")
	}
	if left := leftIn(t, held, 11); left != "fifo-secret" {
		t.Fatalf("bytes were taken from the FIFO: %q left", left)
	}
}

// Review 170 F2 and F3, through the walk: a file swapped for a FIFO with a
// writer after the folder was listed is refused at once and never read.
func TestH5AssetFIFOWithWriterSwappedAfterListing(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "a.mjs"), "ok")
	writeFile(t, filepath.Join(web, "b.mjs"), "ok")
	var held *os.File
	defer func() { assetChecked = nil }()
	assetChecked = func(rel string) {
		if rel != "a.mjs" {
			return
		}
		assetChecked = nil
		path := filepath.Join(web, "b.mjs")
		if err := os.Remove(path); err != nil {
			t.Error(err)
			return
		}
		held = fifoWithData(t, path, "fifo-secret")
	}
	type result struct {
		assets map[string]asset
		err    error
	}
	done := make(chan result, 1)
	go func() { a, err := loadAssets(web); done <- result{a, err} }()
	select {
	case r := <-done:
		for route, a := range r.assets {
			if bytes.Contains(a.body, []byte("fifo")) {
				t.Fatalf("%s served a FIFO", route)
			}
		}
		if r.err == nil {
			t.Fatal("a file swapped for a FIFO was accepted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the walk blocked on a FIFO with a writer")
	}
	if held == nil {
		t.Fatal("the swap did not run")
	}
	if left := leftIn(t, held, 11); left != "fifo-secret" {
		t.Fatalf("bytes were taken from the FIFO: %q left", left)
	}
}
