package api

import (
	"testing"
)

// Pass FT2c, review 201 F6 (surviving mutants M31, M32): a key or passkey
// held only by a revoked device is not paired, even though a device record
// still holds it, so unlocking a live session with it answers "not_paired",
// not "forbidden".

func TestFT2cUnlockWithARevokedDevicesKeyIsNotPaired(t *testing.T) {
	f := setup(t)
	first := newAppKey(t)
	f.pairApp(t, first, f.mintCode(t))
	firstCookie := f.cookie
	f.cookie = nil
	f.seed = 2
	second := newAppKey(t)
	secondID := f.pairApp(t, second, f.mintCode(t))["device"].(map[string]any)["id"].(string)
	// Device two removes itself, from its own fresh session.
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": secondID}, 204)
	f.cookie = firstCookie
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	wantCode(t, f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(second.public()), "signature": encode(second.sign(t, "assert", origin, ch))}, 403), "not_paired")
}

func TestFT2cUnlockWithARevokedDevicesPasskeyIsNotPaired(t *testing.T) {
	f := setup(t)
	f.enroll(t) // device one: passkey seed 1
	first := f.cookie
	f.cookie = nil
	f.seed = 2
	secondID := f.enroll(t) // device two: passkey seed 2
	// Device two removes itself, from its own fresh session.
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": secondID}, 204)
	f.cookie = first
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	id, cd, ad, sig := assertion(2, ch, 1)
	wantCode(t, f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403), "not_paired")
}
