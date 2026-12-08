package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func get(t *testing.T, a *API, path string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("GET", origin+path, nil)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	return w
}

// The page and its files are a startup snapshot: exact routes, known types,
// no symlinks and nothing outside the folder reachable at request time.
func TestAssetsAreAStartupSnapshot(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "index.html"), "<!doctype html><title>page</title>")
	writeFile(t, filepath.Join(web, "app.mjs"), "export const x = 1;")
	writeFile(t, filepath.Join(web, "app.css"), "body{}")
	writeFile(t, filepath.Join(web, "vendor", "xterm", "xterm.mjs"), "export class Terminal {}")
	writeFile(t, filepath.Join(web, "vendor", "xterm", "SHA256SUMS"), "sums")
	writeFile(t, filepath.Join(web, "tool.exe"), "binary")
	outside := filepath.Join(t.TempDir(), "secret.mjs")
	writeFile(t, outside, "secret")
	if err := os.Symlink(outside, filepath.Join(web, "link.mjs")); err != nil {
		t.Fatal(err)
	}
	f := setupWeb(t, web)
	cases := []struct {
		path, ctype, body string
		status            int
	}{
		{"/", "text/html; charset=utf-8", "<!doctype html><title>page</title>", 200},
		{"/assets/app.mjs", "text/javascript; charset=utf-8", "export const x = 1;", 200},
		{"/assets/app.css", "text/css; charset=utf-8", "body{}", 200},
		{"/assets/vendor/xterm/xterm.mjs", "text/javascript; charset=utf-8", "export class Terminal {}", 200},
	}
	for _, c := range cases {
		w := get(t, f.api, c.path)
		if w.Code != c.status || w.Header().Get("Content-Type") != c.ctype || w.Body.String() != c.body {
			t.Fatalf("%s: %d %q %q", c.path, w.Code, w.Header().Get("Content-Type"), w.Body.String())
		}
	}
	for _, path := range []string{"/assets/index.html", "/assets/tool.exe", "/assets/link.mjs", "/assets/vendor/xterm/SHA256SUMS", "/assets/../secret.mjs", "/assets/missing.mjs", "/assets/"} {
		if w := get(t, f.api, path); w.Code == http.StatusOK {
			t.Fatalf("%s served", path)
		}
	}
	// A change on disk after start is not served: the snapshot is fixed.
	writeFile(t, filepath.Join(web, "app.mjs"), "changed")
	if w := get(t, f.api, "/assets/app.mjs"); w.Body.String() != "export const x = 1;" {
		t.Fatal("asset read at request time")
	}
	// Assets need no session; API routes still do.
	if w := get(t, f.api, "/api/me"); w.Code != http.StatusUnauthorized {
		t.Fatal("api without session", w.Code)
	}
}

func TestMissingWebServesPlaceholder(t *testing.T) {
	f := setupWeb(t, filepath.Join(t.TempDir(), "absent"))
	w := get(t, f.api, "/")
	if w.Code != 200 || !strings.Contains(w.Body.String(), "Lab terminal") || w.Header().Get("Content-Type") != "text/html; charset=utf-8" {
		t.Fatal("placeholder", w.Code, w.Body.String())
	}
}
