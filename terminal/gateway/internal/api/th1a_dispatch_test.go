package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

// TH1-1: anything after the one JSON object in a POST body answers 400
// bad_request, and a refused body does not use up the code.
func TestTH1ADispatchRefusesTrailingData(t *testing.T) {
	f := setup(t)
	code, err := f.table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	send := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", origin+"/api/enroll/begin", strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		// Straight to dispatch: the gate in front already refuses a body
		// that is not exactly one JSON object, so ServeHTTP could not show
		// dispatch's own check (defence in depth).
		f.api.dispatch(&jsonErrors{ResponseWriter: w}, r)
		return w
	}
	good := `{"code":"` + code + `"}`
	for _, tail := range []string{"]", "}", "junk", " ]", `{"code":"x"}`} {
		w := send(good + tail)
		if w.Code != 400 || errorOf(t, w) != "bad_request" {
			t.Fatalf("tail %q: %d %s", tail, w.Code, w.Body.String())
		}
	}
	if w := send(good + " \n  "); w.Code != 200 {
		t.Fatalf("trailing whitespace refused: %d %s", w.Code, w.Body.String())
	}
}
