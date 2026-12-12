package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"testing"

	"agentdashboard/terminal/gateway/internal/device"
)

// HZ DS1-F1 (API side): registryError maps the not-saved sentinel by identity
// (errors.Is), so a wrapped sentinel answers 500 not_saved, and a plain
// error that only has the same text does not.
func TestHZRegistryErrorNotSavedByIdentity(t *testing.T) {
	for name, tc := range map[string]struct {
		err    error
		status int
		code   string
	}{
		"sentinel":         {device.ErrNotSaved, 500, "not_saved"},
		"wrapped":          {fmt.Errorf("revoke: %w", device.ErrNotSaved), 500, "not_saved"},
		"joined":           {errors.Join(errors.New("other"), device.ErrNotSaved), 500, "not_saved"},
		"same text, plain": {errors.New(device.ErrNotSaved.Error()), 403, "forbidden"},
		"wrapped as text":  {fmt.Errorf("revoke: %v", device.ErrNotSaved), 403, "forbidden"},
	} {
		t.Run(name, func(t *testing.T) {
			w := httptest.NewRecorder()
			registryError(w, tc.err)
			var body map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if w.Code != tc.status || body["error"] != tc.code {
				t.Fatalf("%v answered %d %v, want %d %s", tc.err, w.Code, body, tc.status, tc.code)
			}
		})
	}
}
