package api

import (
	"bytes"
	"net/http"
	"testing"

	"agentdashboard/terminal/gateway/internal/gate"
)

// Pass FT2, terminal-web-2's server half: the gateway answers "not_paired"
// exactly when the requesting device's key (or passkey) is in no live device
// of the registry: removed, reset or never paired. Every other refusal keeps
// its own code, so the page forgets its pairing only when it truly is gone.

func wantCode(t *testing.T, out map[string]any, code string) {
	t.Helper()
	if out["error"] != code {
		t.Fatalf("error %v, want %q", out["error"], code)
	}
}

// keySignIn asks for a sign-in challenge and answers it with key.
func (f *fixture) keySignIn(t *testing.T, key appKey, want int) map[string]any {
	t.Helper()
	ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	return f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, want)
}

func TestFT2SignInWithAKeyNeverPairedIsNotPaired(t *testing.T) {
	f := setup(t)
	f.pairApp(t, newAppKey(t), f.mintCode(t))
	f.cookie = nil
	wantCode(t, f.keySignIn(t, newAppKey(t), 403), "not_paired")
	if f.cookie != nil {
		t.Fatal("a refused sign-in set a cookie")
	}
}

func TestFT2SignInAfterTheDeviceWasRemovedIsNotPaired(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	out := f.pairApp(t, key, f.mintCode(t))
	id := out["device"].(map[string]any)["id"].(string)
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": id}, 204)
	f.cookie = nil
	wantCode(t, f.keySignIn(t, key, 403), "not_paired")
}

func TestFT2SignInAfterAResetIsNotPaired(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	f.cookie = nil
	if err := f.devices.Reset(); err != nil {
		t.Fatal(err)
	}
	wantCode(t, f.keySignIn(t, key, 403), "not_paired")
}

// Refusals that say nothing about the pairing keep "forbidden": a burned or
// unknown challenge, and a signature that does not verify.
func TestFT2OtherSignInRefusalsKeepForbidden(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	f.cookie = nil
	ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	wantCode(t, f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", "https://other.invalid", ch))}, 403), "forbidden")
	// The challenge was burned by that attempt.
	wantCode(t, f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403), "forbidden")
	// A stranger's key with a burned challenge proves nothing either.
	wantCode(t, f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(newAppKey(t).public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403), "forbidden")
	// A stranger's key that does not sign its own proof is not "not paired".
	stranger := newAppKey(t)
	ch = decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	wantCode(t, f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(stranger.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403), "forbidden")
	f.keySignIn(t, key, 200)
}

func TestFT2PasskeySignIn(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.cookie = nil
	ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	_, cd, ad, sig := assertion(f.seed, ch, 2)
	unknown := bytes.Repeat([]byte{f.seed + 1}, 16)
	wantCode(t, f.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(unknown), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403), "not_paired")
	// A known passkey whose assertion does not verify keeps "forbidden".
	ch = decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	id, cd, ad, _ := assertion(f.seed, ch, 3)
	wantCode(t, f.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403), "forbidden")
}

// Unlock: a key held by no live device is not paired; the paired key with a
// bad proof is only forbidden.
func TestFT2UnlockWithAnUnpairedKey(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	stranger := newAppKey(t)
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	wantCode(t, f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(stranger.public()), "signature": encode(stranger.sign(t, "assert", origin, ch))}, 403), "not_paired")
	ch = decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	wantCode(t, f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", "https://other.invalid", ch))}, 403), "forbidden")
}

// A key that belongs to another live device is paired, just not to this
// session: "forbidden".
func TestFT2UnlockWithAnotherDevicesKeyIsForbidden(t *testing.T) {
	f := setup(t)
	first := newAppKey(t)
	f.pairApp(t, first, f.mintCode(t))
	firstCookie := f.cookie
	// A second phone, paired from the first device's code path.
	f.cookie = nil
	f.seed = 2
	second := newAppKey(t)
	f.pairApp(t, second, f.mintCode(t))
	f.cookie = firstCookie
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	wantCode(t, f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(second.public()), "signature": encode(second.sign(t, "assert", origin, ch))}, 403), "forbidden")
}

func TestFT2PasskeyUnlockWithAnUnknownCredential(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	_, cd, ad, sig := assertion(f.seed, ch, 1)
	unknown := bytes.Repeat([]byte{f.seed + 1}, 16)
	wantCode(t, f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(unknown), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403), "not_paired")
}

// Shell list and ticket: a live session whose device is not live in the
// registry is not paired.
func TestFT2ShellRoutesForAnUnpairedDevice(t *testing.T) {
	f := setup(t)
	item, err := f.table.Create("device-gone")
	if err != nil {
		t.Fatal(err)
	}
	f.cookie = &http.Cookie{Name: gate.CookieName, Value: item.ID}
	wantCode(t, f.request(t, "GET", "/api/shells", nil, 403), "not_paired")
	wantCode(t, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 403), "not_paired")
	wantCode(t, f.request(t, "POST", "/api/shells", map[string]any{}, 403), "not_paired")
}

// A paired device's shell routes keep their own refusals.
func TestFT2ShellRoutesForAPairedDeviceKeepTheirCodes(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.request(t, "GET", "/api/shells", nil, 200)
	wantCode(t, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 403), "stepup_required")
}
