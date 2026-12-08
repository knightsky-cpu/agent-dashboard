package api

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"testing"
)

// Pass W5 (D10): the Lab Ops app pairs and unlocks with its own Touch ID key
// in the phone's secure chip, through the registry's v1 device-key proof.
type appKey struct{ private *ecdsa.PrivateKey }

func newAppKey(t *testing.T) appKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return appKey{k}
}
func (k appKey) public() []byte {
	return elliptic.Marshal(elliptic.P256(), k.private.X, k.private.Y)
}

// sign builds the exact message the app signs: the app, not the page, puts
// in the ceremony and the terminal's own origin.
func (k appKey) sign(t *testing.T, ceremony, origin string, challenge []byte) []byte {
	t.Helper()
	h := sha256.Sum256([]byte("lab-term-devicekey-v1\n" + ceremony + "\n" + origin + "\n" + encode(challenge)))
	sig, err := ecdsa.SignASN1(rand.Reader, k.private, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

// mintCode returns a pairing code from an enrolled, stepped-up device and
// leaves the fixture with no cookie, as a new phone would be.
func (f *fixture) mintCode(t *testing.T) string {
	f.enroll(t)
	f.step(t, 1)
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
	f.cookie = nil
	return code
}

func (f *fixture) pairApp(t *testing.T, key appKey, code string) map[string]any {
	grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": code}, 200)["grant"].(string)
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "devicekey"}, 200)["challenge"])
	return f.request(t, "POST", "/api/pair/finish-key", map[string]any{"grant": grant, "label": "lane-phone", "challenge": encode(ch),
		"publicKey": encode(key.public()), "signature": encode(key.sign(t, "register", origin, ch))}, 200)
}

func TestAppKeyPairsThenUnlocks(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	out := f.pairApp(t, key, f.mintCode(t))
	if out["device"].(map[string]any)["label"] != "lane-phone" || f.cookie == nil {
		t.Fatal("paired device", out)
	}
	if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != false {
		t.Fatal("a paired session must unlock before shells")
	}
	f.request(t, "POST", "/api/shells", map[string]any{}, 403)
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	before := f.cookie.Value
	got := f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 200)
	if _, ok := got["stepUpUntil"].(float64); !ok || f.cookie.Value == before {
		t.Fatal("unlock did not rotate the session", got)
	}
	if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != true {
		t.Fatal("not unlocked")
	}
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
}

func TestAppKeyRefusals(t *testing.T) {
	t.Run("register proof cannot unlock and assert proof cannot pair", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": f.mintCode(t)}, 200)["grant"].(string)
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "devicekey"}, 200)["challenge"])
		f.request(t, "POST", "/api/pair/finish-key", map[string]any{"grant": grant, "label": "lane-phone", "challenge": encode(ch),
			"publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403)
		if f.cookie != nil {
			t.Fatal("refused pairing set a cookie")
		}
	})
	t.Run("a signature for another origin is refused", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": f.mintCode(t)}, 200)["grant"].(string)
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "devicekey"}, 200)["challenge"])
		f.request(t, "POST", "/api/pair/finish-key", map[string]any{"grant": grant, "label": "lane-phone", "challenge": encode(ch),
			"publicKey": encode(key.public()), "signature": encode(key.sign(t, "register", "https://evil.invalid", ch))}, 403)
	})
	t.Run("a first-time setup grant cannot pair an app key", func(t *testing.T) {
		f := setup(t)
		code, err := f.table.NewBootstrap()
		if err != nil {
			t.Fatal(err)
		}
		grant := f.request(t, "POST", "/api/enroll/begin", map[string]any{"code": code}, 200)["grant"].(string)
		f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "devicekey"}, 403)
	})
	t.Run("a grant cannot ask for an assertion", func(t *testing.T) {
		f := setup(t)
		grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": f.mintCode(t)}, 200)["grant"].(string)
		f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "assert"}, 403)
	})
	t.Run("another key cannot unlock the paired device", func(t *testing.T) {
		f := setup(t)
		f.pairApp(t, newAppKey(t), f.mintCode(t))
		other := newAppKey(t)
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(other.public()), "signature": encode(other.sign(t, "assert", origin, ch))}, 403)
		if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != false {
			t.Fatal("unlocked by a foreign key")
		}
	})
	t.Run("unlock needs a session and pairing needs base64url", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": "AA", "publicKey": encode(key.public()), "signature": "AA"}, 401)
		f.request(t, "POST", "/api/pair/finish-key", map[string]any{"grant": "x", "label": "lane-phone", "challenge": "A+", "publicKey": "AA", "signature": "AA"}, 400)
	})
}
