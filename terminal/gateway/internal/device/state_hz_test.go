package device

import "testing"

// HZ PB-F2: a version 2 device with any one device-level field omitted (not
// null) is damage, never a zero value. A missing revoked would un-revoke a
// device; a missing passkeys or deviceKeys would drop a credential list.
func TestHZStateV2RefusesAMissingDeviceField(t *testing.T) {
	v2 := pbbV2(t)
	for _, remove := range []bool{false, true} {
		how := "null"
		if remove {
			how = "missing"
		}
		for _, f := range hzV2DeviceFields {
			f := f
			th1cRefuses(t, "v2 device "+how+" "+f, th1cEdit(t, v2, func(m map[string]any) {
				th1cEach(t, m, "", func(o map[string]any) { th1cBreak(o, f, remove) })
			}))
		}
	}
	// Each device on its own, so a field another check would catch on a
	// different device (a root's device key behind an endorsement) cannot
	// hide a weakened shape check.
	for i := range v2Devices(t, v2) {
		for _, f := range hzV2DeviceFields {
			i, f := i, f
			th1cRefuses(t, "v2 device "+f+" missing on device "+string(rune('0'+i)), th1cEdit(t, v2, func(m map[string]any) {
				delete(m["devices"].([]any)[i].(map[string]any), f)
			}))
		}
	}
	if _, _, _, err := decodeState(v2, origin); err != nil {
		t.Fatal("the good v2 file was refused:", err)
	}
}

// The fields version 2 writes for every device, spelled out here so that
// dropping one from the production list is caught.
var hzV2DeviceFields = []string{"id", "label", "issuerId", "created", "revoked", "passkeys", "deviceKeys", "root", "endorsements"}

func v2Devices(t *testing.T, body []byte) []any {
	t.Helper()
	var out []any
	th1cEdit(t, body, func(m map[string]any) { out = m["devices"].([]any) })
	if len(out) < 2 {
		t.Fatal("the fixture needs at least two devices")
	}
	return out
}
