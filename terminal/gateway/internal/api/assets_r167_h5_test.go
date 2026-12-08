package api

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Review 167 F1: a symlink swapped in inside the page folder, relative or
// absolute, at the file or at a folder on its path, is never read through:
// hidden files and files of unknown types stay unserved.
func TestH5AssetInsideLinkSwapNeverFollowed(t *testing.T) {
	for _, c := range []struct{ name, swap, link, check string }{
		{"relative file link to a hidden file", "app.mjs", ".env", "app.mjs"},
		{"absolute file link to a hidden file", "app.mjs", "", "app.mjs"},
		{"relative file link to an unknown type", "app.mjs", "tool.exe", "app.mjs"},
		{"relative folder link to a hidden folder", "vendor", ".git", "vendor/lib.mjs"},
	} {
		t.Run(c.name, func(t *testing.T) {
			web := t.TempDir()
			writeFile(t, filepath.Join(web, ".env"), "hidden-secret")
			writeFile(t, filepath.Join(web, "tool.exe"), "hidden-secret")
			writeFile(t, filepath.Join(web, ".git", "lib.mjs"), "hidden-secret")
			writeFile(t, filepath.Join(web, "app.mjs"), "ok")
			writeFile(t, filepath.Join(web, "vendor", "lib.mjs"), "ok")
			link := c.link
			if link == "" {
				link = filepath.Join(web, ".env")
			}
			defer func() { assetChecked = nil }()
			assetChecked = func(rel string) {
				if rel != c.check {
					return
				}
				assetChecked = nil
				path := filepath.Join(web, c.swap)
				if err := os.RemoveAll(path); err != nil {
					t.Error(err)
					return
				}
				if err := os.Symlink(link, path); err != nil {
					t.Error(err)
				}
			}
			assets, err := loadAssets(web)
			for route, a := range assets {
				if strings.Contains(string(a.body), "hidden-secret") {
					t.Fatalf("%s served a skipped file through a link", route)
				}
			}
			if err == nil {
				t.Fatal("a page folder that changed under the walk was accepted")
			}
		})
	}
}
