package webauthn

import (
	"strings"
	"testing"
)

// These supplemental cases were added during the condition sweep; they extend
// coverage without changing production behaviour.
func TestAdditionalBoundaries(t *testing.T) {
	for _, host := range []string{"a", "a-z09.invalid", strings.Repeat("a", 63) + ".invalid", strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 61)} {
		if _, e := NewVerifier(Config{host, "https://" + host}); e != nil {
			t.Fatal(e)
		}
	}
	for _, host := range []string{strings.Repeat("a", 64) + ".invalid", strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 62), "a{.invalid", "a/.invalid", "a:.invalid", "a`.invalid"} {
		_, e := NewVerifier(Config{host, "https://" + host})
		requireCode(t, e, "config_rpid")
	}
	for _, port := range []string{"1", "65535", "90", "0443"} {
		if _, e := NewVerifier(Config{"alpha.invalid", "https://alpha.invalid:" + port}); e != nil {
			t.Fatal(e)
		}
	}
	_, badOrigin := NewVerifier(Config{"alpha.invalid", "443"})
	requireCode(t, badOrigin, "config_origin")
	v := verifier(t)
	cd, ao := validRegistration()
	requireCode(t, v.clientData(nil, clientChange(cd, "challenge", false), "webauthn.create"), "client_challenge")
	for _, field := range []string{`"a":[`, `"a":[?]`, `"a":{"b":`, `"a":{"b":?}`, `"a":{"b"}`, `"a":{"b":1,}`, `"a":[1,]`} {
		requireCode(t, v.clientData(testChallenge, clientChangeRaw(cd, field), "webauthn.create"), "client_json")
	}
	good := registrationAuth(testID(16), encMap(cosePairs()...), 0x45)
	for _, ad := range [][]byte{registrationAuth(nil, encMap(cosePairs()...), 0x45)[:55], good[:71]} {
		_, e := v.VerifyRegistration(testChallenge, cd, attestation(ad))
		if len(ad) == 71 {
			requireCode(t, e, "cbor_truncated")
		} else {
			requireCode(t, e, "credential_id")
		}
	}
	for _, field := range []string{"fmt", "attStmt", "authData"} {
		pairs := []testPair{{encText("fmt"), encText("none")}, {encText("attStmt"), []byte{0xa0}}, {encText("authData"), encBytes(good)}}
		for i := range pairs {
			if string(pairs[i].k) == string(encText(field)) {
				pairs[i].k = encText("other")
			}
		}
		_, e := v.VerifyRegistration(testChallenge, cd, encMap(pairs...))
		requireCode(t, e, "attestation_shape")
	}
	extra := encMap(testPair{encText("fmt"), encText("none")}, testPair{encText("attStmt"), []byte{0xa0}}, testPair{encText("authData"), encBytes(good)}, testPair{encText("extra"), []byte{0}})
	_, e := v.VerifyRegistration(testChallenge, cd, extra)
	requireCode(t, e, "attestation_shape")
	_, e = v.VerifyRegistration(testChallenge, cd, append(ao, 0))
	requireCode(t, e, "cbor_trailing")
	for _, c := range []struct {
		i     int
		value []byte
		code  string
	}{{0, []byte{0x22}, "cose_kty"}, {1, []byte{6}, "cose_alg"}, {2, []byte{0x21}, "cose_curve"}, {4, encText(strings.Repeat("a", 32)), "cose_coordinate"}, {3, encBytes(make([]byte, 33)), "cose_coordinate"}, {4, encBytes(make([]byte, 31)), "cose_coordinate"}} {
		pairs := cosePairs()
		pairs[c.i].v = c.value
		_, e := v.VerifyRegistration(testChallenge, cd, attestation(registrationAuth(testID(16), encMap(pairs...), 0x45)))
		requireCode(t, e, c.code)
	}
}
