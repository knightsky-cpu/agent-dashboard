package webauthn

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/asn1"
	"math/big"
	"testing"
)

type signatureValues struct{ R, S *big.Int }

// A fixed nonce and fixed-seed synthetic key make fixtures repeatable. Never
// use this signer with a real credential: nonce reuse reveals a private key.
func sign(ad, cd []byte, high bool) []byte {
	key := syntheticKey()
	n := key.Curve.Params().N
	k := big.NewInt(19)
	x, _ := key.Curve.ScalarBaseMult(k.Bytes())
	r := new(big.Int).Mod(x, n)
	hash := sha256.Sum256(cd)
	msg := append(append([]byte{}, ad...), hash[:]...)
	digest := sha256.Sum256(msg)
	s := new(big.Int).Mul(r, key.D)
	s.Add(s, new(big.Int).SetBytes(digest[:]))
	s.Mul(s, new(big.Int).ModInverse(k, n))
	s.Mod(s, n)
	half := new(big.Int).Rsh(new(big.Int).Set(n), 1)
	if (s.Cmp(half) > 0) != high {
		s.Sub(n, s)
	}
	b, _ := asn1.Marshal(signatureValues{r, s})
	return b
}
func storedCredential(t testing.TB) Credential {
	t.Helper()
	cd, ao := validRegistration()
	c, e := verifier(t).VerifyRegistration(testChallenge, cd, ao)
	if e != nil {
		t.Fatal(e)
	}
	return c
}
func TestAssertionInvalidCoordinates(t *testing.T) {
	for _, c := range []struct {
		name string
		x, y *big.Int
	}{{"nil X", nil, big.NewInt(1)}, {"nil Y", big.NewInt(1), nil}, {"nonzero off curve", big.NewInt(1), big.NewInt(1)}} {
		t.Run(c.name, func(t *testing.T) {
			stored := storedCredential(t)
			stored.PublicKey = &ecdsa.PublicKey{Curve: elliptic.P256(), X: c.x, Y: c.y}
			cd, ad := clientJSON("webauthn.get"), authHeader(5, 8)
			_, err := verifier(t).VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, sign(ad, cd, false))
			requireCode(t, err, "stored_key")
		})
	}
}
func TestAssertionRoundTrip(t *testing.T) {
	v := verifier(t)
	stored := storedCredential(t)
	cd := clientJSON("webauthn.get")
	ad := authHeader(5, 8)
	for _, high := range []bool{false, true} {
		result, err := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, sign(ad, cd, high))
		if err != nil || result.SignCount != 8 || result.BackedUp {
			t.Errorf("round trip high=%v: %+v %v", high, result, err)
		}
	}
	for _, n := range []int{16, 1023} {
		c := stored
		c.ID = testID(n)
		if _, err := v.VerifyAssertion(testChallenge, c, c.ID, cd, ad, sign(ad, cd, false)); err != nil {
			t.Fatal(err)
		}
	}

	for _, flags := range []byte{5, 13, 29} {
		ad := authHeader(flags, 8)
		result, err := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, sign(ad, cd, false))
		if err != nil || result.BackedUp != (flags&16 != 0) {
			t.Error("backup state", result, err)
		}
	}
	for _, c := range []struct {
		old, new uint32
		valid    bool
	}{{0, 0, true}, {0, 1, true}, {1, 2, true}, {7, 8, true}, {0, 0xffffffff, true}, {7, 7, false}, {7, 6, false}, {7, 0, false}, {0xffffffff, 0, false}, {0xffffffff, 0xffffffff, false}} {
		stored.SignCount = c.old
		ad := authHeader(5, c.new)
		_, err := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, sign(ad, cd, false))
		if c.valid {
			if err != nil {
				t.Fatal(err)
			}
		} else {
			requireCode(t, err, "sign_count")
		}
	}
}
func TestAssertionRefusals(t *testing.T) {
	v := verifier(t)
	stored := storedCredential(t)
	cd := clientJSON("webauthn.get")
	ad := authHeader(5, 8)
	sig := sign(ad, cd, false)
	for _, c := range []struct {
		ad   []byte
		code string
	}{{ad[:36], "auth_short"}, {authHeader(4, 8), "auth_up"}, {authHeader(1, 8), "auth_uv"}, {authHeader(21, 8), "auth_backup"}, {authHeader(0x85, 8), "auth_extensions"}, {authHeader(0x45, 8), "auth_at"}, {append(append([]byte{}, ad...), 0), "auth_trailing"}} {
		_, e := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, c.ad, sign(c.ad, cd, false))
		requireCode(t, e, c.code)
	}
	wrong := bytes.Clone(ad)
	wrong[0] ^= 1
	_, err := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, wrong, sign(wrong, cd, false))
	requireCode(t, err, "auth_rpid")
	_, err = v.VerifyAssertion(testChallenge, stored, testID(17), cd, ad, sig)
	requireCode(t, err, "credential_id")
	for _, n := range []int{15, 1024} {
		c := stored
		c.ID = testID(n)
		_, err = v.VerifyAssertion(testChallenge, c, c.ID, cd, ad, sig)
		requireCode(t, err, "credential_id")
	}
	_, err = v.VerifyAssertion(testChallenge, stored, stored.ID, clientJSON("webauthn.create"), ad, sig)
	requireCode(t, err, "client_type")
	_, err = v.VerifyAssertion(testChallenge, stored, stored.ID, clientChange(cd, "extra", 1), ad, sig)
	requireCode(t, err, "signature")
	_, err = v.VerifyAssertion(testChallenge, stored, stored.ID, cd, authHeader(5, 9), sig)
	requireCode(t, err, "signature")
	for _, bad := range [][]byte{nil, {}, {0}, append(bytes.Clone(sig), 0), {0x30, 6, 2, 1, 0, 2, 1, 0}, {0x30, 6, 2, 1, 0xff, 2, 1, 1}, {0x30, 7, 2, 2, 0, 1, 2, 1, 1}, append([]byte{0x30, 0x81, sig[1]}, sig[2:]...), {0x30, 0x80, 2, 1, 1, 2, 1, 1, 0, 0}} {
		_, e := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, bad)
		requireCode(t, e, "signature")
	}
	// A syntactically valid signature made for a different key must fail too.
	other := stored
	other.PublicKey = &ecdsa.PublicKey{Curve: elliptic.P256()}
	other.PublicKey.X, other.PublicKey.Y = elliptic.P256().ScalarBaseMult([]byte{2})
	_, err = v.VerifyAssertion(testChallenge, other, stored.ID, cd, ad, sig)
	requireCode(t, err, "signature")
	mismatched := stored
	mismatched.PublicKey = &ecdsa.PublicKey{Curve: elliptic.P384(), X: stored.PublicKey.X, Y: stored.PublicKey.Y}
	_, err = v.VerifyAssertion(testChallenge, mismatched, stored.ID, cd, ad, sig)
	requireCode(t, err, "stored_key")

	for _, key := range []*ecdsa.PublicKey{nil, {}, {Curve: elliptic.P256()}, {Curve: elliptic.P256(), X: big.NewInt(0), Y: big.NewInt(0)}, {Curve: elliptic.P384(), X: big.NewInt(0), Y: big.NewInt(0)}} {
		c := stored
		c.PublicKey = key
		_, e := v.VerifyAssertion(testChallenge, c, c.ID, cd, ad, sig)
		requireCode(t, e, "stored_key")
	}
}
