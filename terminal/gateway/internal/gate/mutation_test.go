package gate

import (
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Removing or raising LimitReader must fail even when the final status is 413.
type boundedBody struct {
	t    *testing.T
	read int
}

func (b *boundedBody) Read(p []byte) (int, error) {
	b.t.Helper()
	if b.read+len(p) > 33 {
		b.t.Fatalf("body read exceeded cap+1: pulled=%d next=%d", b.read, len(p))
	}
	for i := range p {
		p[i] = ' '
	}
	b.read += len(p)
	return len(p), nil
}
func (b *boundedBody) Close() error { return nil }

func TestChunkedBodyReadIsBounded(t *testing.T) {
	body := &boundedBody{t: t}
	request := httptest.NewRequest("POST", origin+"/session", nil)
	request.Body, request.ContentLength, request.TransferEncoding = body, -1, []string{"chunked"}
	request.Header.Set("Origin", origin)
	request.Header.Set("Content-Type", "application/json")
	called := false
	handler := makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if called || response.Code != 413 || body.read != 33 {
		t.Fatalf("called=%v status=%d read=%d", called, response.Code, body.read)
	}
}

func TestEveryStateChangingMethodRequiresExactOrigin(t *testing.T) {
	for _, method := range []string{"POST", "DELETE", "PUT", "PATCH", "OPTIONS", "PURGE"} {
		for _, supplied := range []struct {
			name, value string
			present     bool
		}{
			{name: "absent"},
			{name: "empty", present: true},
			{name: "null", value: "null", present: true},
			{name: "default-port", value: "https://alpha.invalid", present: true},
			{name: "short-port", value: "https://alpha.invalid:88", present: true},
			{name: "port-prefix", value: "https://alpha.invalid:884", present: true},
			{name: "wrong-host", value: "https://beta.invalid:8843", present: true},
			{name: "wrong-case", value: "https://ALPHA.invalid:8843", present: true},
			{name: "exact", value: origin, present: true},
		} {
			t.Run(method+"/"+supplied.name, func(t *testing.T) {
				called := false
				handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {method}}, MaxBodyBytes: 32}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { called = true; w.WriteHeader(204) }))
				if err != nil {
					t.Fatal(err)
				}
				request := httptest.NewRequest(method, origin+"/session", strings.NewReader("{}"))
				if supplied.present {
					// Preserve a present-but-empty value; an absent header is
					// a separate rejection case above.
					request.Header["Origin"] = []string{supplied.value}
				}
				request.Header.Set("Content-Type", "application/json")
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				want := 403
				if supplied.present && supplied.value == origin {
					want = 204
				}
				if response.Code != want || called != (want == 204) {
					t.Fatalf("called=%v status=%d want=%d", called, response.Code, want)
				}
			})
		}
	}
}

func TestContentTypeRequiresParsedExactMediaType(t *testing.T) {
	for _, mediaType := range []string{"text/plain; x=json", "application/jsonx", "application/json-seq", "json", "application/json; charset", "application/json; charset=utf-8"} {
		t.Run(mediaType, func(t *testing.T) {
			called := false
			handler := makeGate(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { called = true; w.WriteHeader(204) }))
			request := httptest.NewRequest("POST", origin+"/session", strings.NewReader("{}"))
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", mediaType)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			want := 415
			if mediaType == "application/json; charset=utf-8" {
				want = 204
			}
			if response.Code != want || called != (want == 204) {
				t.Fatalf("called=%v status=%d want=%d", called, response.Code, want)
			}
		})
	}
}

// Unlike ResponseRecorder, this writer records informational responses without
// committing the final response; each snapshot represents headers sent on wire.
type statusSnapshot struct {
	status int
	header http.Header
}
type informationalWriter struct {
	header    http.Header
	snapshots []statusSnapshot
	committed bool
}

func (w *informationalWriter) Header() http.Header { return w.header }
func (w *informationalWriter) WriteHeader(status int) {
	if w.committed {
		return
	}
	w.snapshots = append(w.snapshots, statusSnapshot{status, w.header.Clone()})
	if status >= 200 || status == 101 {
		w.committed = true
	}
}
func (w *informationalWriter) Write(p []byte) (int, error) {
	if !w.committed {
		w.WriteHeader(200)
	}
	return len(p), nil
}

func TestInformationalResponseDoesNotCommitSecurityWriter(t *testing.T) {
	writer := &informationalWriter{header: make(http.Header)}
	handler := makeGate(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(103)
		for name := range w.Header() {
			w.Header().Del(name)
		}
		_, _ = w.Write([]byte("ok"))
	}))
	handler.ServeHTTP(writer, httptest.NewRequest("GET", origin+"/session", nil))
	if len(writer.snapshots) != 2 || writer.snapshots[0].status != 103 || writer.snapshots[1].status != 200 {
		t.Fatalf("statuses=%v", writer.snapshots)
	}
	for i, snapshot := range writer.snapshots {
		for name, want := range map[string]string{"Content-Security-Policy": "frame-ancestors 'none'", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store"} {
			if snapshot.header.Get(name) != want {
				t.Errorf("response %d status=%d %s=%q want=%q", i, snapshot.status, name, snapshot.header.Get(name), want)
			}
		}
	}
}

func TestSessionCookieMaxAgeIssueAndDelete(t *testing.T) {
	for _, age := range []int{60, -1} {
		response := httptest.NewRecorder()
		SetSessionCookie(response, "minted", age)
		raw := response.Result().Header.Get("Set-Cookie")
		want := "Max-Age=60"
		if age < 0 {
			want = "Max-Age=0"
		}
		if !strings.Contains(raw, "; "+want+";") {
			t.Fatalf("cookie=%q missing %s", raw, want)
		}
	}
}

func TestCookieWhitespaceIsASCIIOnly(t *testing.T) {
	for _, space := range []string{"\u00a0", "\u3000", "\u2028", "\u0085"} {
		for _, cookie := range []string{space + "__Host-terminal=minted", "__Host-terminal=minted" + space, "other=ok;" + space + "__Host-terminal=minted"} {
			request := httptest.NewRequest("GET", origin+"/session", nil)
			request.Header.Set("Cookie", cookie)
			if _, err := SessionCookie(request); err == nil {
				t.Errorf("accepted non-ASCII cookie whitespace: %q", cookie)
			}
		}
	}
	request := httptest.NewRequest("GET", origin+"/session", nil)
	request.Header.Set("Cookie", " \t__Host-terminal=minted \t")
	if value, err := SessionCookie(request); value != "minted" || err != nil {
		t.Fatalf("ASCII whitespace rejected: %q %v", value, err)
	}
}

func TestCaseExactFetchCookieAndMethod(t *testing.T) {
	for _, fetch := range []string{"Same-Origin", "NONE"} {
		request := httptest.NewRequest("GET", origin+"/session", nil)
		request.Header.Set("Sec-Fetch-Site", fetch)
		response := httptest.NewRecorder()
		makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("handler called") })).ServeHTTP(response, request)
		if response.Code != 403 {
			t.Fatalf("fetch=%q status=%d", fetch, response.Code)
		}
	}
	request := httptest.NewRequest("get", origin+"/session", strings.NewReader("{}"))
	request.Header.Set("Origin", origin)
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("handler called") })).ServeHTTP(response, request)
	if response.Code != 405 {
		t.Fatalf("lowercase method status=%d", response.Code)
	}
	request = httptest.NewRequest("GET", origin+"/session", nil)
	request.Header.Set("Cookie", "__host-terminal=minted; __Host-Terminal=other")
	if value, err := SessionCookie(request); value != "" || err != nil {
		t.Fatalf("non-exact cookie selected: %q %v", value, err)
	}
}

type errorBody struct{}

func (errorBody) Read(p []byte) (int, error) {
	return copy(p, "{}"), errors.New("synthetic read error")
}
func (errorBody) Close() error { return nil }
func TestBodyReadErrorRejectsEvenValidObject(t *testing.T) {
	request := httptest.NewRequest("POST", origin+"/session", nil)
	request.Body, request.ContentLength = errorBody{}, -1
	request.Header.Set("Origin", origin)
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("handler called") })).ServeHTTP(response, request)
	if response.Code != 400 {
		t.Fatalf("read error status=%d", response.Code)
	}
}

func TestGateConfigurationValidationBranches(t *testing.T) {
	tests := map[string]func(*Config){
		"parse":          func(c *Config) { c.Origin = "https://alpha.invalid:%" },
		"scheme":         func(c *Config) { c.Origin = "http://alpha.invalid:8843" },
		"host":           func(c *Config) { c.Origin = "https:///" },
		"user":           func(c *Config) { c.Origin = "https://user@alpha.invalid:8843" },
		"path":           func(c *Config) { c.Origin = origin + "/" },
		"query":          func(c *Config) { c.Origin = origin + "?x=y" },
		"fragment":       func(c *Config) { c.Origin = origin + "#fragment" },
		"opaque":         func(c *Config) { c.Origin = "https:opaque" },
		"force_query":    func(c *Config) { c.Origin = origin + "?" },
		"zero_cap":       func(c *Config) { c.MaxBodyBytes = 0 },
		"overflow_cap":   func(c *Config) { c.MaxBodyBytes = math.MaxInt64 },
		"hosts":          func(c *Config) { c.Hosts = nil },
		"empty_host":     func(c *Config) { c.Hosts = append(c.Hosts, "") },
		"invalid_host":   func(c *Config) { c.Hosts = append(c.Hosts, "bad/host") },
		"origin_allowed": func(c *Config) { c.Hosts = []string{"beta.invalid:8843"} },
		"routes":         func(c *Config) { c.Routes = nil },
		"route_prefix":   func(c *Config) { c.Routes = map[string][]string{"session": {"GET"}} },
		"route_query":    func(c *Config) { c.Routes = map[string][]string{"/session?x=y": {"GET"}} },
		"route_fragment": func(c *Config) { c.Routes = map[string][]string{"/session#f": {"GET"}} },
		"route_methods":  func(c *Config) { c.Routes = map[string][]string{"/session": nil} },
	}
	for name, alter := range tests {
		t.Run(name, func(t *testing.T) {
			config := Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32}
			alter(&config)
			if _, err := New(config, http.NotFoundHandler()); err == nil {
				t.Fatal("invalid configuration accepted")
			}
		})
	}
}

var _ io.ReadCloser = (*boundedBody)(nil)

// A correct Origin must not mask a missing JSON-object body check on a method
// other than POST. The valid case ensures the route actually allows the method.
func TestEveryStateChangingMethodRequiresJSONObject(t *testing.T) {
	for _, method := range []string{"POST", "DELETE", "PUT", "PATCH", "OPTIONS", "PURGE"} {
		for _, body := range []struct {
			name, data, mediaType string
			status                int
		}{
			{"absent_reader", "", "", 415},
			{"absent_no_body", "", "", 415},
			{"absent_nil", "", "", 415},
			{"empty_json", "", "application/json", 400},
			{"wrong_media_type", "{}", "text/plain", 415},
			{"array", "[]", "application/json", 400},
			{"null", "null", "application/json", 400},
			{"string", `"value"`, "application/json", 400},
			{"object", "{}", "application/json", 204},
		} {
			t.Run(method+"/"+body.name, func(t *testing.T) {
				called := false
				handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {method}}, MaxBodyBytes: 32}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { called = true; w.WriteHeader(204) }))
				if err != nil {
					t.Fatal(err)
				}
				request := httptest.NewRequest(method, origin+"/session", strings.NewReader(body.data))
				// A real bodyless server request uses NoBody; an empty reader
				// alone also exercises the separate body-present branch.
				if body.name == "absent_no_body" {
					request = httptest.NewRequest(method, origin+"/session", http.NoBody)
				} else if body.name == "absent_nil" {
					request.Body = nil
				}
				request.Header.Set("Origin", origin)
				if body.mediaType != "" {
					request.Header.Set("Content-Type", body.mediaType)
				}
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				if response.Code != body.status || called != (body.status == 204) {
					t.Fatalf("called=%v status=%d want=%d", called, response.Code, body.status)
				}
			})
		}
	}
}

func TestHostEntriesRejectWhitespace(t *testing.T) {
	for _, whitespace := range []string{" ", "\t", "\r", "\n"} {
		for _, host := range []string{whitespace + "beta.invalid:8843", "beta" + whitespace + ".invalid:8843", "beta.invalid:8843" + whitespace} {
			_, err := New(Config{Hosts: []string{"alpha.invalid:8843", host}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32}, http.NotFoundHandler())
			if err == nil {
				t.Errorf("accepted host entry %q", host)
			}
		}
	}
}
