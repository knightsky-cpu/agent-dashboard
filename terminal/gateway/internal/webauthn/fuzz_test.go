package webauthn

import (
	"errors"
	"testing"
)

func checkFuzzError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		var e Error
		if !errors.As(err, &e) || e.Code == "" || err.Error() != "webauthn: "+e.Code {
			t.Fatal("non-metadata error")
		}
	}
}
func FuzzCBOR(f *testing.F) {
	for _, b := range [][]byte{{0}, {0xa0}, {0x81, 0}, encMap(cosePairs()...), {0xbf}, {0x5b, 255, 255, 255, 255, 255, 255, 255, 255}} {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) { _, err := decodeCBOR(b); checkFuzzError(t, err) })
}
func FuzzRegistration(f *testing.F) {
	cd, ao := validRegistration()
	f.Add(testChallenge, cd, ao)
	f.Add([]byte{}, []byte{}, []byte{})
	v := verifier(f)
	f.Fuzz(func(t *testing.T, challenge, client, att []byte) {
		_, err := v.VerifyRegistration(challenge, client, att)
		checkFuzzError(t, err)
	})
}
func FuzzAssertion(f *testing.F) {
	v := verifier(f)
	stored := storedCredential(f)
	cd := clientJSON("webauthn.get")
	ad := authHeader(5, 8)
	f.Add(testChallenge, stored.ID, cd, ad, sign(ad, cd, true))
	f.Add([]byte{}, []byte{}, []byte{}, []byte{}, []byte{})
	f.Fuzz(func(t *testing.T, challenge, id, client, auth, sig []byte) {
		_, err := v.VerifyAssertion(challenge, stored, id, client, auth, sig)
		checkFuzzError(t, err)
	})
}
