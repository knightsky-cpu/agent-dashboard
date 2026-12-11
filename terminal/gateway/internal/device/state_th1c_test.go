package device

import (
	"encoding/json"
	"testing"
)

// TH1-6: the saved file has one writer, which writes every checked field
// non-null. A null or a gap inside a device, a passkey or an endorsement is
// damage, never a zero value (a null revoked would un-revoke a device, a null
// signCount would switch off the replay counter).

func th1cEdit(t *testing.T, good []byte, fn func(m map[string]any)) []byte {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(good, &m); err != nil {
		t.Fatal(err)
	}
	fn(m)
	out, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// th1cEach runs fn on every object found under devices[*][list][*]; list ""
// means the devices themselves. It fails when nothing was found.
func th1cEach(t *testing.T, m map[string]any, list string, fn func(o map[string]any)) {
	t.Helper()
	n := 0
	for _, d := range m["devices"].([]any) {
		dm := d.(map[string]any)
		if list == "" {
			fn(dm)
			n++
			continue
		}
		for _, o := range dm[list].([]any) {
			fn(o.(map[string]any))
			n++
		}
	}
	if n == 0 {
		t.Fatalf("no %q objects in the fixture", list)
	}
}

// th1cBreak sets field to null, or removes it.
func th1cBreak(o map[string]any, field string, remove bool) {
	if remove {
		delete(o, field)
	} else {
		o[field] = nil
	}
}

func th1cRefuses(t *testing.T, name string, body []byte) {
	t.Helper()
	if _, _, _, err := decodeState(body, origin); err == nil {
		t.Errorf("%s: loaded", name)
	}
}

func TestTH1CStateRefusesNullInside(t *testing.T) {
	v1 := pbV1(t, 1)
	v2 := pbbV2(t)
	for _, remove := range []bool{false, true} {
		how := "null"
		if remove {
			how = "missing"
		}
		// Version 1 top level.
		for _, f := range []string{"devices", "killed", "usedIds"} {
			if !remove && f == "killed" {
				continue // coverage: refused before this pass (PBb F2)
			}
			f := f
			th1cRefuses(t, "v1 "+how+" "+f, th1cEdit(t, v1, func(m map[string]any) { th1cBreak(m, f, remove) }))
		}
		// Version 1 device fields.
		for _, f := range []string{"id", "label", "issuerId", "created", "revoked", "passkeys", "deviceKeys"} {
			f := f
			th1cRefuses(t, "v1 device "+how+" "+f, th1cEdit(t, v1, func(m map[string]any) {
				th1cEach(t, m, "", func(o map[string]any) { th1cBreak(o, f, remove) })
			}))
		}
		// Passkey fields, both versions.
		for name, base := range map[string][]byte{"v1": v1, "v2": v2} {
			for _, f := range []string{"id", "publicKey", "signCount", "backupEligible", "backedUp"} {
				f := f
				th1cRefuses(t, name+" passkey "+how+" "+f, th1cEdit(t, base, func(m map[string]any) {
					th1cEach(t, m, "passkeys", func(o map[string]any) { th1cBreak(o, f, remove) })
				}))
			}
		}
		// Endorsement fields.
		for _, f := range []string{"key", "by", "label", "proof"} {
			f := f
			if remove && f == "label" {
				continue // a missing label is the PB-era shape, dropped not refused (TH1H)
			}
			th1cRefuses(t, "v2 endorsement "+how+" "+f, th1cEdit(t, v2, func(m map[string]any) {
				th1cEach(t, m, "endorsements", func(o map[string]any) { th1cBreak(o, f, remove) })
			}))
		}
		for _, parent := range []string{"key", "by"} {
			for _, f := range []string{"kind", "publicKey"} {
				parent, f := parent, f
				th1cRefuses(t, "v2 endorsement "+parent+" "+how+" "+f, th1cEdit(t, v2, func(m map[string]any) {
					th1cEach(t, m, "endorsements", func(o map[string]any) { th1cBreak(o[parent].(map[string]any), f, remove) })
				}))
			}
		}
		th1cRefuses(t, "v2 endorsement proof "+how+" kind", th1cEdit(t, v2, func(m map[string]any) {
			th1cEach(t, m, "endorsements", func(o map[string]any) { th1cBreak(o["proof"].(map[string]any), "kind", remove) })
		}))
	}
}

// Coverage: the good files still load, a version 1 file with no devices
// included, and a well-formed endorsement with a bad proof is dropped, not
// refused (PBc).
func TestTH1CStateGoodFilesStillLoad(t *testing.T) {
	for name, body := range map[string][]byte{
		"v1":            pbV1(t, 1, 2),
		"v1 no devices": []byte(`{"version":1,"killed":false,"usedIds":[],"devices":[]}`),
		"v2":            pbbV2(t),
	} {
		if _, _, _, err := decodeState(body, origin); err != nil {
			t.Errorf("%s: a good file was refused: %v", name, err)
		}
	}
	bad := th1cEdit(t, pbbV2(t), func(m map[string]any) {
		th1cEach(t, m, "endorsements", func(o map[string]any) { o["proof"].(map[string]any)["signature"] = "AAAA" })
	})
	_, _, _, dropped, err := decodeStateDropping(bad, origin)
	if err != nil || dropped != 1 {
		t.Errorf("bad proof: err %v dropped %d, want a drop and no refusal", err, dropped)
	}
}
