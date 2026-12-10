package device

import (
	"encoding/json"
	"testing"
)

// PBb item 2 (review 231 F2): version 2 always writes every field, so a JSON
// null in any of them is damage, never a zero value. A null root or killed
// would otherwise load as false: a demoted root, a kill switch turned off.

// pbbV2 is a good version-2 file: a migrated root (seed 1) that endorsed a
// device enrolled after it (seed 2), with its device key (seed 11, PBc).
func pbbV2(t *testing.T) []byte {
	t.Helper()
	f, writes := pbFrom(t, pbV1(t, 1))
	ch, _ := f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	_, s, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	addKey(t, f, s.ID, 11)
	b, _ := enroll(t, f, 2)
	if e := f.r.Endorse(s.ID, b.ID, endorseKey(t, key(11), passkeyOwner(2))); e != nil {
		t.Fatal(e)
	}
	good := (*writes)[len(*writes)-1]
	if _, _, _, err := decodeState(good, origin); err != nil {
		t.Fatal("good v2 refused:", err)
	}
	return good
}

func TestPBbStateV2RefusesNull(t *testing.T) {
	good := pbbV2(t)
	edit := func(fn func(m map[string]any)) []byte {
		var m map[string]any
		if err := json.Unmarshal(good, &m); err != nil {
			t.Fatal(err)
		}
		fn(m)
		out, _ := json.Marshal(m)
		return out
	}
	// eachDevice sets field to null on every device, the root included.
	eachDevice := func(field string) []byte {
		return edit(func(m map[string]any) {
			for _, d := range m["devices"].([]any) {
				dm := d.(map[string]any)
				if _, ok := dm[field]; !ok {
					t.Fatalf("version 2 does not write %q", field)
				}
				dm[field] = nil
			}
		})
	}
	cases := map[string][]byte{
		"killed":  edit(func(m map[string]any) { m["killed"] = nil }),
		"usedIds": edit(func(m map[string]any) { m["usedIds"] = nil }),
		"devices": edit(func(m map[string]any) { m["devices"] = nil }),
		// With no devices, a null usedIds cannot be caught by a device's id.
		"usedIds, no devices": []byte(`{"version":2,"killed":false,"usedIds":null,"devices":[]}`),
		"killed, no devices":  []byte(`{"version":2,"killed":null,"usedIds":[],"devices":[]}`),
	}
	for _, field := range []string{"id", "label", "issuerId", "created", "revoked", "passkeys", "deviceKeys", "root", "endorsements"} {
		cases["device "+field] = eachDevice(field)
	}
	for name, body := range cases {
		if _, _, _, err := decodeState(body, origin); err == nil {
			t.Errorf("null %s: loaded", name)
		}
	}
	// The same files with every field written still load.
	for _, body := range [][]byte{good, []byte(`{"version":2,"killed":false,"usedIds":[],"devices":[]}`)} {
		if _, _, _, err := decodeState(body, origin); err != nil {
			t.Errorf("a good file was refused: %v", err)
		}
	}
}

// Version 1 files: a null killed or usedIds is refused too.
func TestPBbStateV1RefusesNull(t *testing.T) {
	for name, body := range map[string]string{
		"killed":  `{"version":1,"killed":null,"usedIds":[],"devices":[]}`,
		"usedIds": `{"version":1,"killed":false,"usedIds":null,"devices":[]}`,
	} {
		if _, _, _, err := decodeState([]byte(body), origin); err == nil {
			t.Errorf("version 1 null %s: loaded", name)
		}
	}
	if _, _, _, err := decodeState([]byte(`{"version":1,"killed":true,"usedIds":[],"devices":[]}`), origin); err != nil {
		t.Errorf("a good version 1 file was refused: %v", err)
	}
	if _, _, _, err := decodeState(pbV1(t, 1), origin); err != nil {
		t.Errorf("a good version 1 file with a device was refused: %v", err)
	}
}
