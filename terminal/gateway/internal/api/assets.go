package api

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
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

// assetStep, when set by a test, runs at a named point of the walk: "listed"
// (an entry was listed, before its lstat), "opened" (a folder or file was
// opened, before its fstat; "." is the web folder) and "statted" (a file's
// fstat passed, before it is read). rel is the entry's path under the web
// folder, except for a file, where it is the name in its folder. It is nil in
// production; a test uses it to change the disk at that moment.
var assetStep func(stage, rel string)

const placeholder = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Lab terminal</title><p>Lab terminal: the page is not installed.</p></html>"

// loadAssets maps "/" to index.html and "/assets/<path>" to every other regular
// file with a known type. Symlinks, hidden files and unknown types are skipped.
// A missing folder gives the placeholder page only. The folder is opened as an
// os.Root and walked by hand from it (walkAssets) without following any link:
// a file or folder swapped for a link while it is read refuses the start.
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
	if assetStep != nil {
		assetStep("opened", ".")
	}
	// The folder opened must be the one checked, not a link swapped in since.
	if opened, err := root.Stat("."); err != nil || !os.SameFile(info, opened) {
		return nil, errors.New("web folder changed while opening")
	}
	if err := walkAssets(root, "", assets); err != nil {
		return nil, err
	}
	return assets, nil
}

// walkAssets adds the page files in dir, a folder already proven to be the one
// checked, under prefix. It never follows a link (review 170 F1): the entries
// are read from the open folder, each one is lstat'ed relative to it, a
// subfolder is entered only through a handle whose own fstat is that very
// folder, and a file is read only if its open handle is that very file. A
// folder or file swapped since its lstat refuses the start.
func walkAssets(dir *os.Root, prefix string, assets map[string]asset) error {
	f, err := dir.Open(".")
	if err != nil {
		return err
	}
	entries, err := f.ReadDir(-1)
	f.Close()
	if err != nil {
		return err
	}
	// One lstat per entry, decided before anything is entered or read.
	type entry struct {
		name string
		info fs.FileInfo
	}
	var list []entry
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if assetStep != nil {
			assetStep("listed", prefix+e.Name())
		}
		info, err := dir.Lstat(e.Name())
		if err != nil {
			return err
		}
		list = append(list, entry{e.Name(), info})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].name < list[j].name })
	for _, e := range list {
		rel := prefix + e.name
		if e.info.IsDir() {
			sub, err := dir.OpenRoot(e.name)
			if err != nil {
				return err
			}
			if assetStep != nil {
				assetStep("opened", rel)
			}
			// OpenRoot opens only a directory; it must be the one lstat'ed.
			opened, err := sub.Stat(".")
			if err != nil || !os.SameFile(e.info, opened) {
				sub.Close()
				return errors.New("web folder changed while reading")
			}
			err = walkAssets(sub, rel+"/", assets)
			sub.Close()
			if err != nil {
				return err
			}
			continue
		}
		// Symlinks, FIFOs, devices and sockets are skipped.
		if !e.info.Mode().IsRegular() {
			continue
		}
		ctype, known := assetTypes[path.Ext(rel)]
		if !known || !assetPath.MatchString(rel) {
			continue
		}
		if e.info.Size() > maxAssetBytes {
			return errors.New("web file too large")
		}
		if len(assets) >= maxAssets {
			return errors.New("too many web files")
		}
		if assetChecked != nil {
			assetChecked(rel)
		}
		body, err := readAsset(dir, e.name, e.info)
		if err != nil {
			return err
		}
		if rel == "index.html" {
			assets["/"] = asset{body, ctype}
			continue
		}
		assets["/assets/"+rel] = asset{body, ctype}
	}
	return nil
}

// readAsset reads the file name in dir. os.Root follows a link whose target
// stays inside the folder, so the open handle is checked before any byte is
// read: it must be the very file the walk lstat'ed (walked), a regular file
// (an inode the walk saw may since be reused) and within the size cap. It
// never blocks on a FIFO swapped in (reviews 167 F1, 170 F2 and F3).
func readAsset(dir *os.Root, name string, walked fs.FileInfo) ([]byte, error) {
	f, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if assetStep != nil {
		assetStep("opened", name)
	}
	fi, err := f.Stat()
	if err != nil || !os.SameFile(walked, fi) || !fi.Mode().IsRegular() || fi.Size() > maxAssetBytes {
		return nil, errors.New("web file changed while reading")
	}
	if assetStep != nil {
		assetStep("statted", name)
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
