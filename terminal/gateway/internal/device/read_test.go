package device

import (
	"bytes"
	"reflect"
	"testing"
)

// Removing a read method, exposing revoked credentials, or returning an aliased
// credential ID breaks this snapshot test.
func TestReadSnapshots(t *testing.T) {
	f := setup(t)
	d, sess := enroll(t, f, 1)
	call := func(name string, args ...reflect.Value) []reflect.Value {
		t.Helper()
		m := reflect.ValueOf(f.r).MethodByName(name)
		if !m.IsValid() {
			t.Fatalf("registry missing read method %s", name)
		}
		return m.Call(args)
	}
	list := call("Devices")[0]
	if list.Len() != 1 || list.Index(0).FieldByName("ID").String() != d.ID || list.Index(0).FieldByName("Passkeys").Int() != 1 {
		t.Fatal("device snapshot")
	}
	info := call("DeviceInfo", reflect.ValueOf(d.ID))
	if !info[1].Bool() || info[0].FieldByName("Label").String() != d.Label {
		t.Fatal("device info")
	}
	if call("DeviceInfo", reflect.ValueOf("missing"))[1].Bool() {
		t.Fatal("unknown device found")
	}
	ids := call("CredentialIDs", reflect.ValueOf(d.ID))[0].Interface().([][]byte)
	if len(ids) != 1 || !bytes.Equal(ids[0], d.Passkeys[0].ID) {
		t.Fatal("credential IDs")
	}
	ids[0][0] ^= 1
	again := call("CredentialIDs", reflect.ValueOf(d.ID))[0].Interface().([][]byte)
	if !bytes.Equal(again[0], d.Passkeys[0].ID) {
		t.Fatal("credential ID aliases state")
	}
	counts := call("Counts")[0]
	if counts.FieldByName("Devices").Int() != 1 || counts.FieldByName("Passkeys").Int() != 1 || counts.FieldByName("Killed").Bool() {
		t.Fatal("counts")
	}
	if err := f.r.Revoke(sess.ID, d.ID); err != nil {
		t.Fatal(err)
	}
	if len(call("CredentialIDs", reflect.ValueOf(d.ID))[0].Interface().([][]byte)) != 0 {
		t.Fatal("revoked credentials exposed")
	}
	if !call("DeviceInfo", reflect.ValueOf(d.ID))[0].FieldByName("Revoked").Bool() {
		t.Fatal("revocation missing")
	}
	f.r.Kill()
	if !call("Counts")[0].FieldByName("Killed").Bool() {
		t.Fatal("kill state missing")
	}
}
