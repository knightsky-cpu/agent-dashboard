package api

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

// asset is one file of the page, read once at start. Requests never touch the
// disk, so nothing outside the snapshot can be served.
type asset struct {
	body  []byte
	ctype string
}

const (
	maxAssetBytes = 4 << 20
	maxAssets     = 256
)

var (
	assetTypes = map[string]string{
		".html":  "text/html; charset=utf-8",
		".css":   "text/css; charset=utf-8",
		".mjs":   "text/javascript; charset=utf-8",
		".js":    "text/javascript; charset=utf-8",
		".json":  "application/json",
		".svg":   "image/svg+xml",
		".png":   "image/png",
		".woff2": "font/woff2",
	}
	assetPath = regexp.MustCompile(`^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$`)
)

const placeholder = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Lab terminal</title><p>Lab terminal: the page is not installed.</p></html>"

// loadAssets maps "/" to index.html and "/assets/<path>" to every other regular
// file with a known type. Symlinks, hidden files and unknown types are skipped.
// A missing folder gives the placeholder page only.
func loadAssets(web string) (map[string]asset, error) {
	assets := map[string]asset{"/": {[]byte(placeholder), assetTypes[".html"]}}
	if web == "" {
		return assets, nil
	}
	// Clean first: lstat of "link/" or "link/." follows the link.
	web = filepath.Clean(web)
	info, err := os.Lstat(web)
	if errors.Is(err, fs.ErrNotExist) {
		return assets, nil
	}
	if err != nil || !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 {
		return nil, errors.New("web folder must be a directory")
	}
	err = filepath.WalkDir(web, func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(web, name)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "." {
			return nil
		}
		if strings.HasPrefix(path.Base(rel), ".") {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() || d.Type()&fs.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		ctype, known := assetTypes[path.Ext(rel)]
		if !known || !assetPath.MatchString(rel) {
			return nil
		}
		fi, err := d.Info()
		if err != nil || fi.Size() > maxAssetBytes {
			return errors.New("web file too large")
		}
		if len(assets) >= maxAssets {
			return errors.New("too many web files")
		}
		body, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		if rel == "index.html" {
			assets["/"] = asset{body, ctype}
			return nil
		}
		assets["/assets/"+rel] = asset{body, ctype}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return assets, nil
}
