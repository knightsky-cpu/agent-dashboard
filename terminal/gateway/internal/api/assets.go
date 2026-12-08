package api

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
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

// assetChecked, when set by a test, runs after the folder (".") or a file
// passed its checks and before it is opened: it lets a test change the folder
// at that moment.
var assetChecked func(rel string)

const placeholder = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Lab terminal</title><p>Lab terminal: the page is not installed.</p></html>"

// loadAssets maps "/" to index.html and "/assets/<path>" to every other regular
// file with a known type. Symlinks, hidden files and unknown types are skipped.
// A missing folder gives the placeholder page only. The folder is walked and
// read through os.OpenRoot: a file or folder swapped for a symlink while it is
// read can never reach outside it.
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
	if assetChecked != nil {
		assetChecked(".")
	}
	root, err := os.OpenRoot(web)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	// The folder opened must be the one checked, not a link swapped in since.
	if opened, err := root.Stat("."); err != nil || !os.SameFile(info, opened) {
		return nil, errors.New("web folder changed while opening")
	}
	err = fs.WalkDir(root.FS(), ".", func(rel string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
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
		if assetChecked != nil {
			assetChecked(rel)
		}
		body, err := readAsset(root, rel, fi)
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

// readAsset reads one file inside root. The file opened must be the very file
// the walk saw (walked is its lstat): os.Root follows a symlink whose target
// stays inside the folder, so a file or folder swapped for such a link since
// the walk would otherwise serve a hidden or skipped file (review 167 F1).
// Nothing is read unless the open descriptor is that file, still regular and
// within the size cap, and it never blocks on a FIFO swapped in.
func readAsset(root *os.Root, rel string, walked fs.FileInfo) ([]byte, error) {
	f, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !os.SameFile(walked, fi) || !fi.Mode().IsRegular() || fi.Size() > maxAssetBytes {
		return nil, errors.New("web file changed while reading")
	}
	body, err := io.ReadAll(io.LimitReader(f, maxAssetBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxAssetBytes {
		return nil, errors.New("web file too large")
	}
	return body, nil
}
