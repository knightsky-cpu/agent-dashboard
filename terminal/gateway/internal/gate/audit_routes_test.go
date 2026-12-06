package gate

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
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
