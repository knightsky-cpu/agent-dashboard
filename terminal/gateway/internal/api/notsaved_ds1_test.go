package api

import (
	"testing"
)

// Pass DS1: a revoke that took effect but was not saved answers 500
// {"error":"not_saved"}; the device is revoked in memory all the same.
func TestRevokeNotSavedIs500(t *testing.T) {
	f := setup(t)
	id := f.enroll(t)
	f.failSave.Store(true)
	before := f.saves.Load()
	if got := f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": id}, 500)["error"]; got != "not_saved" {
		t.Fatalf("error %v, want not_saved", got)
	}
	if f.saves.Load() == before {
		t.Fatal("the revoke never tried to save")
	}
	if d, ok := f.devices.DeviceInfo(id); !ok || !d.Revoked {
		t.Fatal("the device is not revoked in memory")
	}
	f.request(t, "GET", "/api/me", nil, 401)
}

// A saved revoke still answers 204, and every other refusal is unchanged.
func TestRevokeSavedIs204(t *testing.T) {
	f := setup(t)
	id := f.enroll(t)
	if got := f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": "no-such-device"}, 403)["error"]; got != "forbidden" {
		t.Fatalf("unknown target: %v", got)
	}
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": id}, 204)
}

// A refusal while an older change is unsaved keeps its own answer.
func TestRefusalWhileUnsavedKeepsItsAnswer(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.failSave.Store(true)
	f.devices.Kill()
	if got := f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": "x"}, 503)["error"]; got != "killed" {
		t.Fatalf("killed revoke: %v", got)
	}
}
