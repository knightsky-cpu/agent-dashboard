package gate

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

const origin = "https://alpha.invalid:8843"

func makeGate(t *testing.T, next http.Handler) http.Handler {
	t.Helper()
	handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET", "HEAD", "POST"}}, MaxBodyBytes: 32}, next)
	if err != nil {
		t.Fatal(err)
	}
	return handler
}

// Any bypass of the corresponding check would run the handler on these requests.
func TestGateRejectsBeforeHandler(t *testing.T) {
	tests := []struct {
		name, method, path, host, requestOrigin, fetch, contentType, body string
		cookies                                                           []string
		status                                                            int
	}{
		{name: "host", method: "GET", host: "beta.invalid:8843", status: 403},
		{name: "host_port", method: "GET", host: "alpha.invalid:8844", status: 403},
		{name: "host_case", method: "GET", host: "ALPHA.invalid:8843", status: 403},
		{name: "host_no_port", method: "GET", host: "alpha.invalid", status: 403},
		{name: "host_short_port", method: "GET", host: "alpha.invalid:884", status: 403},
		{name: "host_long_port", method: "GET", host: "alpha.invalid:88430", status: 403},
		{name: "host_prefix", method: "GET", host: "alpha", status: 403},
		{name: "host_suffix", method: "GET", host: "invalid:8843", status: 403},
		{name: "missing_origin", method: "POST", body: "{}", contentType: "application/json", status: 403},
		{name: "origin_port", method: "POST", requestOrigin: "https://alpha.invalid:8844", body: "{}", contentType: "application/json", status: 403},
		{name: "origin_scheme", method: "POST", requestOrigin: "http://alpha.invalid:8843", body: "{}", contentType: "application/json", status: 403},
		{name: "origin_suffix", method: "POST", requestOrigin: origin + "/", body: "{}", contentType: "application/json", status: 403},
		{name: "cross_site", method: "GET", fetch: "cross-site", status: 403},
		{name: "same_site", method: "GET", fetch: "same-site", status: 403},
		{name: "method", method: "DELETE", requestOrigin: origin, status: 405},
		{name: "unknown_route", method: "GET", path: "/unknown", status: 404},
		{name: "content_type", method: "POST", requestOrigin: origin, body: "{}", contentType: "text/plain", status: 415},
		{name: "missing_type", method: "POST", requestOrigin: origin, body: "{}", status: 415},
		{name: "array", method: "POST", requestOrigin: origin, body: "[]", contentType: "application/json", status: 400},
		{name: "null", method: "POST", requestOrigin: origin, body: "null", contentType: "application/json", status: 400},
		{name: "string", method: "POST", requestOrigin: origin, body: `"value"`, contentType: "application/json", status: 400},
		{name: "number", method: "POST", requestOrigin: origin, body: "42", contentType: "application/json", status: 400},
		{name: "malformed", method: "POST", requestOrigin: origin, body: "{", contentType: "application/json", status: 400},
		{name: "trailing", method: "POST", requestOrigin: origin, body: "{} {}", contentType: "application/json", status: 400},
		{name: "empty", method: "POST", requestOrigin: origin, contentType: "application/json", status: 400},
		{name: "size", method: "POST", requestOrigin: origin, body: `{"value":"` + strings.Repeat("x", 32) + `"}`, contentType: "application/json", status: 413},
		{name: "get_body", method: "GET", body: "[]", contentType: "application/json", status: 400},
		{name: "duplicate_cookie", method: "GET", cookies: []string{"__Host-terminal=a; __Host-terminal=b"}, status: 400},
		{name: "duplicate_other_cookie", method: "GET", cookies: []string{"a=1", "a=2"}, status: 400},
		{name: "malformed_cookie", method: "GET", cookies: []string{"__Host-terminal=a; broken"}, status: 400},
		{name: "invalid_cookie_name", method: "GET", cookies: []string{"bad name=value"}, status: 400},
		{name: "invalid_cookie_value", method: "GET", cookies: []string{"__Host-terminal=bad\x01value"}, status: 400},
		{name: "empty_cookie_header", method: "GET", cookies: []string{""}, status: 400},
		{name: "empty_cookie_leading", method: "GET", cookies: []string{"; __Host-terminal=a"}, status: 400},
		{name: "empty_cookie_middle", method: "GET", cookies: []string{"__Host-terminal=a;; other=b"}, status: 400},
		{name: "empty_cookie_trailing", method: "GET", cookies: []string{"__Host-terminal=a;"}, status: 400},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			called := false
			handler := makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
			path := test.path
			if path == "" {
				path = "/session"
			}
			request := httptest.NewRequest(test.method, origin+path, strings.NewReader(test.body))
			if test.host != "" {
				request.Host = test.host
			}
			if test.requestOrigin != "" {
				request.Header.Set("Origin", test.requestOrigin)
			}
			if test.fetch != "" {
				request.Header.Set("Sec-Fetch-Site", test.fetch)
			}
			if test.contentType != "" {
				request.Header.Set("Content-Type", test.contentType)
			}
			for _, cookie := range test.cookies {
				request.Header.Add("Cookie", cookie)
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if called || response.Code != test.status {
				t.Fatalf("called=%v status=%d want=%d", called, response.Code, test.status)
			}
			assertHeaders(t, response)
			if test.status == 405 && response.Header().Get("Allow") != "GET, HEAD, POST" {
				t.Fatal("missing method allow-list")
			}
		})
	}
}

func assertHeaders(t *testing.T, response *httptest.ResponseRecorder) {
	t.Helper()
	headers := response.Result().Header
	for key, want := range map[string]string{"Content-Security-Policy": "frame-ancestors 'none'", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store"} {
		if headers.Get(key) != want {
			t.Fatalf("committed %s = %q, want %q", key, headers.Get(key), want)
		}
	}
}

func TestAllowedRequestsKeepBodyAndSecureCookie(t *testing.T) {
	for _, method := range []string{"GET", "HEAD", "POST"} {
		for _, fetch := range []string{"", "same-origin", "none"} {
			t.Run(method+"/"+fetch, func(t *testing.T) {
				called := false
				handler := makeGate(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					called = true
					if method == "POST" {
						data, _ := io.ReadAll(r.Body)
						if string(data) != `{"value":1}` {
							t.Fatalf("body=%s", data)
						}
					}
					id, err := SessionCookie(r)
					if err != nil || id != "minted" {
						t.Fatalf("cookie=%q err=%v", id, err)
					}
					SetSessionCookie(w, "rotated", 60)
					w.WriteHeader(204)
				}))
				body := ""
				if method == "POST" {
					body = `{"value":1}`
				}
				request := httptest.NewRequest(method, origin+"/session?ignored=secret", strings.NewReader(body))
				request.Header.Set("Origin", origin)
				if fetch != "" {
					request.Header.Set("Sec-Fetch-Site", fetch)
				}
				request.Header.Set("Content-Type", "application/json; charset=utf-8")
				request.Header.Set("Cookie", "session=ignored; __Host-terminal=minted")
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				if !called || response.Code != 204 {
					t.Fatalf("status=%d called=%v", response.Code, called)
				}
				assertHeaders(t, response)
				cookies := response.Result().Cookies()
				if len(cookies) != 1 || cookies[0].Name != "__Host-terminal" || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].Path != "/" || cookies[0].Domain != "" || cookies[0].SameSite != http.SameSiteStrictMode {
					t.Fatalf("unsafe cookie=%v", cookies)
				}
			})
		}
	}
}

func TestUnknownLengthBodyAndDuplicateHeaders(t *testing.T) {
	for _, field := range []string{"size", "Origin", "Sec-Fetch-Site", "Content-Type"} {
		t.Run(field, func(t *testing.T) {
			called := false
			handler := makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
			request := httptest.NewRequest("POST", origin+"/session", strings.NewReader("{}"))
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "application/json")
			want := 403
			switch field {
			case "size":
				request.Body = io.NopCloser(strings.NewReader(strings.Repeat(" ", 33)))
				request.ContentLength = -1
				want = 413
			case "Origin":
				request.Header.Add(field, origin)
			case "Sec-Fetch-Site":
				request.Header.Add(field, "same-origin")
				request.Header.Add(field, "none")
			case "Content-Type":
				request.Header.Add(field, "application/json")
				want = 415
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if called || response.Code != want {
				t.Fatalf("called=%v status=%d want=%d", called, response.Code, want)
			}
		})
	}
}

func TestOnlyHostCookieIsRead(t *testing.T) {
	request := httptest.NewRequest("GET", origin+"/session", nil)
	request.Header.Set("Cookie", "terminal=secret; session=secret; __Secure-terminal=secret")
	value, err := SessionCookie(request)
	if err != nil || value != "" {
		t.Fatalf("accepted unprefixed cookie=%q err=%v", value, err)
	}
	request.Header.Add("Cookie", "other=1; other=2")
	if _, err := SessionCookie(request); err == nil {
		t.Fatal("duplicate cookie accepted outside wrapper")
	}
}

func TestGateAuditDoesNotIncludeRequestSecrets(t *testing.T) {
	var out bytes.Buffer
	log, _ := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
	handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32, Audit: log}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("called") }))
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("GET", origin+"/session?key=query-secret", nil)
	request.Host = "host-secret.invalid:8843"
	request.Header.Set("Cookie", "__Host-terminal=cookie-secret")
	handler.ServeHTTP(httptest.NewRecorder(), request)
	if !strings.Contains(out.String(), `"reason":"host"`) || strings.Contains(out.String(), "secret") {
		t.Fatalf("audit=%s", out.String())
	}
}

// A downstream response must not remove the boundary's security policy.
func TestSecurityHeadersSurviveHandlerOverrides(t *testing.T) {
	for _, writeHeader := range []bool{false, true} {
		for _, remove := range []bool{false, true} {
			name := map[bool]string{false: "implicit", true: "explicit"}[writeHeader] + "/" + map[bool]string{false: "overwrite", true: "delete"}[remove]
			t.Run(name, func(t *testing.T) {
				handler := makeGate(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					for _, name := range []string{"Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "Cache-Control"} {
						if remove {
							w.Header().Del(name)
						} else {
							w.Header().Set(name, "unsafe")
						}
					}
					if writeHeader {
						w.WriteHeader(201)
					} else {
						w.Write([]byte("ok"))
					}
				}))
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, httptest.NewRequest("GET", origin+"/session", nil))
				assertHeaders(t, response)
			})
		}
	}
}

func TestGateBodyLimitBoundaryAndConcurrentCalls(t *testing.T) {
	handler := makeGate(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	var group sync.WaitGroup
	for range 40 {
		group.Go(func() {
			request := httptest.NewRequest("POST", origin+"/session", strings.NewReader(`{"v":"`+strings.Repeat("x", 24)+`"}`))
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != 204 {
				t.Errorf("at-cap object denied: %d", response.Code)
			}
		})
	}
	group.Wait()
}

func TestWriterUnwrapAndEmptyResponsesRetainHeaders(t *testing.T) {
	for _, unwrap := range []bool{false, true} {
		t.Run(map[bool]string{false: "empty", true: "unwrap"}[unwrap], func(t *testing.T) {
			response := httptest.NewRecorder()
			handler := makeGate(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for _, name := range []string{"Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "Cache-Control"} {
					w.Header().Del(name)
				}
				if unwrap {
					wrapped, ok := w.(interface{ Unwrap() http.ResponseWriter })
					if !ok {
						t.Fatal("writer cannot unwrap")
					}
					raw := wrapped.Unwrap()
					if raw != response {
						t.Fatal("unwrap lost writer")
					}
					// Commit through the raw writer, as an unwrapped controller may do.
					raw.WriteHeader(http.StatusNoContent)
				}
			}))
			handler.ServeHTTP(response, httptest.NewRequest("GET", origin+"/session", nil))
			// Model net/http's implicit commit after an empty handler returns.
			if !unwrap {
				response.WriteHeader(http.StatusOK)
			}
			assertHeaders(t, response)
		})
	}
}

func TestInvalidGateConfiguration(t *testing.T) {
	valid := Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32}
	for _, alter := range []func(*Config){
		func(c *Config) { c.Hosts = nil }, func(c *Config) { c.Hosts = []string{"bad/host"} }, func(c *Config) { c.Hosts = []string{"beta.invalid:8843"} }, func(c *Config) { c.Origin = "http://alpha.invalid:8843" }, func(c *Config) { c.Origin = origin + "/path" }, func(c *Config) { c.Origin = origin + "?key=secret" }, func(c *Config) { c.MaxBodyBytes = 0 }, func(c *Config) { c.Routes = nil }, func(c *Config) { c.Routes = map[string][]string{"/empty": nil} },
	} {
		config := valid
		alter(&config)
		if _, err := New(config, http.NotFoundHandler()); err == nil {
			t.Fatal("invalid configuration accepted")
		}
	}
	if _, err := New(valid, nil); err == nil {
		t.Fatal("nil downstream accepted")
	}
}

func TestGateSnapshotsAllowLists(t *testing.T) {
	config := Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32}
	called := false
	handler, err := New(config, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	if err != nil {
		t.Fatal(err)
	}
	config.Hosts[0] = "beta.invalid:8843"
	config.Routes["/session"][0] = "POST"
	config.Routes["/unknown"] = []string{"GET"}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest("GET", origin+"/session", nil))
	if !called {
		t.Fatal("allow-lists changed after construction")
	}
	called = false
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest("GET", origin+"/unknown", nil))
	if called || response.Code != 404 {
		t.Fatal("late route was allowed")
	}
}

// Host authorization is a byte-exact authority match, including an absent
// port. None of these malformed or related authorities may reach a handler.
func TestHostIsExactAuthority(t *testing.T) {
	for _, allowed := range []string{"alpha.invalid:8843", "alpha.invalid"} {
		t.Run(allowed, func(t *testing.T) {
			for _, host := range []string{"evil.alpha.invalid:8843", "xalpha.invalid:8843", "", " alpha.invalid:8843", "alpha.invalid:8843 ", "\talpha.invalid:8843\t", "alpha.invalid:1", "alpha.invalid:8843"} {
				if host == allowed {
					continue
				}
				t.Run(host, func(t *testing.T) {
					called := false
					handler, err := New(Config{Hosts: []string{allowed}, Origin: "https://" + allowed, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
					if err != nil {
						t.Fatal(err)
					}
					request := httptest.NewRequest("GET", "https://"+allowed+"/session", nil)
					request.Host = host // Set even the empty value: NewRequest supplies one.
					response := httptest.NewRecorder()
					handler.ServeHTTP(response, request)
					if called || response.Code != http.StatusForbidden {
						t.Fatalf("called=%v status=%d want=403", called, response.Code)
					}
				})
			}
			// A portless allow-list must remain usable for its exact authority.
			handler, err := New(Config{Hosts: []string{allowed}, Origin: "https://" + allowed, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
			if err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest("GET", "https://"+allowed+"/session", nil))
			if response.Code != 204 {
				t.Fatal("exact authority refused")
			}
		})
	}
}
