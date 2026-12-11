package api

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
)

// TH1-4: a change that would make the owners frame too big is 409 limit,
// which the page already shows as a limit.
func TestTH1AOwnersLimitStatus(t *testing.T) {
	w := httptest.NewRecorder()
	registryError(w, errors.New("device: owners limit"))
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"limit"`) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}
