package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/wsterm"

	"github.com/coder/websocket"
)

// Review 128 F1: every refusal, including the gate's and the bridge's, reaches
// the page as the contract's {"error": code} JSON.
func TestRefusalsAreContractJSON(t *testing.T) {
	f := setup(t)
	cases := []struct {
		name   string
		build  func() *http.Request
		status int
		code   string
	}{
		{"unknown route", func() *http.Request { return httptest.NewRequest("GET", origin+"/api/nonexistent", nil) }, 404, "not_found"},
		{"missing asset", func() *http.Request { return httptest.NewRequest("GET", origin+"/assets/missing.mjs", nil) }, 404, "not_found"},
		{"bad host", func() *http.Request {
			r := httptest.NewRequest("GET", origin+"/api/me", nil)
			r.Host = "evil.invalid"
			return r
		}, 403, "forbidden"},
		{"bad origin", func() *http.Request {
			r := httptest.NewRequest("POST", origin+"/api/enroll/begin", strings.NewReader(`{"code":"x"}`))
			r.Header.Set("Origin", "https://evil.invalid")
			r.Header.Set("Content-Type", "application/json")
			return r
		}, 403, "forbidden"},
		{"wrong method", func() *http.Request { return httptest.NewRequest("GET", origin+"/api/ticket", nil) }, 405, "bad_request"},
	}
	for _, c := range cases {
		w := httptest.NewRecorder()
		f.api.ServeHTTP(w, c.build())
		var body map[string]string
		if w.Code != c.status || w.Header().Get("Content-Type") != "application/json" || json.Unmarshal(w.Body.Bytes(), &body) != nil || body["error"] != c.code || len(body) != 1 {
			t.Fatalf("%s: %d %q %q", c.name, w.Code, w.Header().Get("Content-Type"), w.Body.String())
		}
	}
}

// Review 128 F5: the gate's refusals are audited.
func TestGateRefusalsAreAudited(t *testing.T) {
	f := setup(t)
	f.audit.Reset()
	r := httptest.NewRequest("GET", origin+"/api/me", nil)
	r.Host = "evil.invalid"
	f.api.ServeHTTP(httptest.NewRecorder(), r)
	if f.audit.Len() == 0 {
		t.Fatal("gate refusal not audited")
	}
}

// Review 128 F2: a trailing slash must not let the page folder be a symlink.
func TestWebFolderSymlinkWithTrailingSlash(t *testing.T) {
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "secret.mjs"), "secret")
	link := filepath.Join(t.TempDir(), "web-link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	for _, web := range []string{link, link + "/", link + "/."} {
		if _, err := loadAssets(web); err == nil {
			t.Fatalf("%q: symlinked web folder accepted", web)
		}
	}
}

// Review 128 F4: input on an open terminal keeps the session's idle deadline
// fresh, so typing for longer than the idle limit never signs the owner out.
func TestTerminalInputRefreshesIdle(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener; lead must run the idle refresh check")
	}
	if err != nil {
		t.Fatal(err)
	}
	f := setup(t)
	f.api.config.Start = func(context.Context, []string, term.Options) (wsterm.Terminal, error) { return newEcho(), nil }
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
	server.Start()
	defer server.Close()
	f.server = server
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return http.DefaultTransport.RoundTrip(r)
	})
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws?ticket="+ticket+"&shell=lab-term-1", &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	// The fixture's idle limit is one hour. Type every 40 minutes, three times.
	for i := 0; i < 3; i++ {
		f.advance(40 * time.Minute)
		data := []byte("typing\n")
		if err := c.Write(ctx, websocket.MessageBinary, data); err != nil {
			t.Fatal(err)
		}
		var got []byte
		for len(got) < len(data) {
			_, part, e := c.Read(ctx)
			if e != nil {
				t.Fatal("echo", i, e)
			}
			got = append(got, part...)
		}
		if !bytes.Equal(got, data) {
			t.Fatal("echo changed bytes")
		}
	}
	if !f.table.Allowed(f.cookie.Value) {
		t.Fatal("session expired while the owner was typing")
	}
}
