package api

import (
	"testing"
)

// Pass W7: a paired device signs in again with no code. The phone's app key or
// a browser's passkey answers a sign-in challenge that belongs to no session.

func TestPasskeySignInAgain(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.cookie = nil // the browser was closed
	f.request(t, "GET", "/api/me", nil, 401)
	opts := f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)
	if opts["rpId"] != "alpha.invalid" || opts["userVerification"] != "required" {
		t.Fatal("sign-in options", opts)
	}
	if list, ok := opts["allowCredentials"].([]any); !ok || len(list) != 0 {
		t.Fatal("sign-in must not list credentials to an unknown caller", opts)
	}
	ch := decode(t, opts["challenge"])
	id, cd, ad, sig := assertion(f.seed, ch, 2)
	out := f.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 200)
	if f.cookie == nil || out["stepUpUntil"] == nil {
		t.Fatal("no session after sign-in", out)
	}
	if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != true {
		t.Fatal("sign-in session not unlocked")
	}
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
}

func TestAppKeySignInAgain(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	f.cookie = nil // the app was closed
	ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 200)
	if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != true {
		t.Fatal("app-key sign-in session not unlocked")
	}
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
}

func TestSignInRefusals(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	f.cookie = nil
	f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "register"}, 400)
	ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	stranger := newAppKey(t)
	f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(stranger.public()), "signature": encode(stranger.sign(t, "assert", origin, ch))}, 403)
	if f.cookie != nil {
		t.Fatal("refused sign-in set a cookie")
	}
	// The challenge was burned by the failed attempt.
	f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403)
	f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": "A+", "publicKey": "AA", "signature": "AA"}, 400)
}
