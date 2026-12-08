package device

import (
	"bytes"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// Pass H5d, review 142 F5 and review 144 N1: a saved file is held to the same
// rules as the live paths that made it. Credential IDs are 16 to 1023 bytes,
// a device has at most 4 passkeys and 2 device keys, and an issuer is another
// device in the same file.

func storedDevice(id string, passkeys, keys int, idLen int, seed byte) *Device {
	d := &Device{ID: id, Label: "lane-1", Created: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	for i := range passkeys {
		k := key(seed + byte(i))
		d.Passkeys = append(d.Passkeys, webauthn.Credential{ID: bytes.Repeat([]byte{seed + byte(i)}, idLen), PublicKey: &k.PublicKey})
	}
	for i := range keys {
		k := key(seed + 100 + byte(i))
		d.DeviceKeys = append(d.DeviceKeys, &k.PublicKey)
	}
	return d
}

func decodeDevices(devices ...*Device) error {
	all := make(map[string]*Device)
	used := make(map[string]bool)
	for _, d := range devices {
		all[d.ID] = d
		used[d.ID] = true
	}
	tbl, _ := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: time.Minute, BootstrapAttempts: 3})
	_, e := New(Config{Sessions: tbl, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Saved: encodeState(all, used, false)})
	return e
}

func TestSavedCredentialIDBounds(t *testing.T) {
	for _, n := range []int{15, 16, 1023, 1024} {
		e := decodeDevices(storedDevice("dev-a", 1, 0, n, 1))
		if (e == nil) != (n >= 16 && n <= 1023) {
			t.Fatalf("credential ID of %d bytes: %v", n, e)
		}
	}
}

func TestSavedPasskeyAndKeyCaps(t *testing.T) {
	for _, c := range []struct{ passkeys, keys int }{{4, 2}, {5, 0}, {0, 3}, {1, 0}, {0, 1}} {
		e := decodeDevices(storedDevice("dev-a", c.passkeys, c.keys, 16, 1))
		if (e == nil) != (c.passkeys <= 4 && c.keys <= 2) {
			t.Fatalf("%d passkeys and %d keys: %v", c.passkeys, c.keys, e)
		}
	}
}

func TestSavedIssuerMustBeAnotherSavedDevice(t *testing.T) {
	issuer := storedDevice("dev-a", 1, 0, 16, 1)
	paired := func(by string) *Device {
		d := storedDevice("dev-b", 0, 1, 16, 20)
		d.IssuerID = by
		return d
	}
	if e := decodeDevices(issuer, paired("dev-a")); e != nil {
		t.Fatal("paired device with its issuer refused", e)
	}
	// A revoked issuer stays in the file, so its paired devices still load.
	revoked := storedDevice("dev-a", 1, 0, 16, 1)
	revoked.Revoked = true
	if e := decodeDevices(revoked, paired("dev-a")); e != nil {
		t.Fatal("paired device of a revoked issuer refused", e)
	}
	// The issuer may sort after the device it paired.
	late := storedDevice("dev-c", 1, 0, 16, 1)
	if e := decodeDevices(late, paired("dev-c")); e != nil {
		t.Fatal("issuer sorted after its paired device refused", e)
	}
	for _, by := range []string{"dev-z", "dev-b"} {
		if e := decodeDevices(issuer, paired(by)); e == nil {
			t.Fatalf("issuer %q accepted", by)
		}
	}
}
