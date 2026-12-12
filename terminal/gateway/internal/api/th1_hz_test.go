package api

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// HZ TH1-9: the same trailing data, sent through the whole handler (the gate
// in front of dispatch), is refused by the gate: one gate_rejected event with
// reason "body", and the single-use code is not spent.
func TestHZTrailingDataIsRefusedAtTheGate(t *testing.T) {
	f := setup(t)
	code, err := f.table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	good := `{"code":"` + code + `"}`
	send := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", origin+"/api/enroll/begin", strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		f.api.ServeHTTP(w, r)
		return w
	}
	for _, tail := range []string{"]", "}", "junk", " ]", `{"code":"x"}`} {
		f.audit.Reset()
		w := send(good + tail)
		if w.Code != 400 || errorOf(t, w) != "bad_request" {
			t.Fatalf("tail %q: %d %s", tail, w.Code, w.Body.String())
		}
		var e struct{ Kind, Reason string }
		if err := json.Unmarshal([]byte(strings.TrimSpace(f.audit.String())), &e); err != nil || e.Kind != "gate_rejected" || e.Reason != "body" {
			t.Fatalf("tail %q: refused by the gate, audited as %q (%v)", tail, f.audit.String(), err)
		}
	}
	if w := send(good); w.Code != 200 {
		t.Fatalf("the refused bodies spent the code: %d %s", w.Code, w.Body.String())
	}
}
