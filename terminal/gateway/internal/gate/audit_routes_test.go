package gate

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Gate rejection metadata must retain the endpoint template, never its query.
func TestGateRejectionAuditRoutes(t *testing.T) {
	for _, path := range []string{"/", "/session", "/ticket", "/bootstrap", "/revoke", "/kill", "/unknown"} {
		t.Run(path, func(t *testing.T) {
			var out bytes.Buffer
			log, err := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32, Audit: log}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("rejected handler called") }))
			if err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest("GET", origin+path+"?secret=synthetic", nil)
			request.Host = "beta.invalid:8843"
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != 403 {
				t.Fatalf("status=%d", response.Code)
			}
			decoder := json.NewDecoder(&out)
			var event struct{ Kind, Route, Reason string }
			if err := decoder.Decode(&event); err != nil {
				t.Fatal(err)
			}
			want := path
			if path == "/unknown" {
				want = "unknown"
			}
			if event.Kind != "gate_rejected" || event.Route != want || event.Reason != "host" {
				t.Fatalf("metadata=%v", event)
			}
			if err := decoder.Decode(&event); err != io.EOF {
				t.Fatalf("extra event or invalid JSON: %v", err)
			}
		})
	}
}

// Pin each rejection branch independently: a correct refusal with the wrong
// reason mislabels security metadata even though the access decision is safe.
func TestGateRejectionAuditReasons(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		status       int
		change       func(*http.Request)
	}{
		{"host", "host", 403, func(r *http.Request) { r.Host = "beta.invalid:8843" }},
		{"origin", "origin", 403, func(r *http.Request) { r.Header.Set("Origin", "null") }},
		{"fetch-site", "fetch_site", 403, func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }},
		{"route", "method", 404, func(r *http.Request) { r.URL.Path = "/unknown" }},
		{"method", "method", 405, func(r *http.Request) { r.Method = "GET" }},
		{"cookie", "cookie", 400, func(r *http.Request) { r.Header.Set("Cookie", "other=a; other=b") }},
		{"declared-size", "body_size", 413, func(r *http.Request) { r.ContentLength = 33 }},
		{"read-size", "body_size", 413, func(r *http.Request) {
			r.ContentLength = -1
			r.Body = io.NopCloser(strings.NewReader(strings.Repeat(" ", 33)))
		}},
		{"read-error", "body", 400, func(r *http.Request) { r.Body = errorBody{} }},
		{"content-type-absent", "body", 415, func(r *http.Request) { r.Header.Del("Content-Type") }},
		{"content-type-invalid", "body", 415, func(r *http.Request) { r.Header.Set("Content-Type", "application/json; charset") }},
		{"non-object", "body", 400, func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader("[]")) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			log, err := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"POST"}}, MaxBodyBytes: 32, Audit: log}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("rejected handler called") }))
			if err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest("POST", origin+"/session?secret=synthetic", strings.NewReader("{}"))
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "application/json")
			tc.change(request)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != tc.status {
				t.Fatalf("status=%d want=%d", response.Code, tc.status)
			}
			decoder := json.NewDecoder(&out)
			var event struct{ Kind, Route, Reason string }
			if err := decoder.Decode(&event); err != nil {
				t.Fatal(err)
			}
			route := "/session"
			if tc.name == "route" {
				route = "unknown"
			}
			if event.Kind != "gate_rejected" || event.Route != route || event.Reason != tc.reason {
				t.Fatalf("metadata=%v want reason=%s route=%s", event, tc.reason, route)
			}
			if err := decoder.Decode(&event); err != io.EOF {
				t.Fatalf("extra event or invalid JSON: %v", err)
			}
		})
	}
}
