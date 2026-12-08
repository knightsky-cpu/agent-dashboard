package webauthn

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/binary"
	"math/big"
	"math/rand"
	"sort"
	"testing"
)

type testPair struct{ k, v []byte }

func encMap(pairs ...testPair) []byte {
	sort.Slice(pairs, func(i, j int) bool {
		if len(pairs[i].k) != len(pairs[j].k) {
			return len(pairs[i].k) < len(pairs[j].k)
		}
		return bytes.Compare(pairs[i].k, pairs[j].k) < 0
	})
	b := encHead(5, uint64(len(pairs)))
	for _, p := range pairs {
		b = append(b, p.k...)
		b = append(b, p.v...)
	}
	return b
}
func encBytes(b []byte) []byte { return append(encHead(2, uint64(len(b))), b...) }
func encText(s string) []byte  { return append(encHead(3, uint64(len(s))), []byte(s)...) }
func syntheticKey() *ecdsa.PrivateKey {
	rng := rand.New(rand.NewSource(25))
	seed := make([]byte, 32)
	_, _ = rng.Read(seed)
	d := new(big.Int).SetBytes(seed)
	d.Mod(d, new(big.Int).Sub(elliptic.P256().Params().N, big.NewInt(1)))
	d.Add(d, big.NewInt(1))
	x, y := elliptic.P256().ScalarBaseMult(d.Bytes())
	return &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, D: d}
}
func cosePairs() []testPair {
	key := syntheticKey()
	return []testPair{{[]byte{1}, []byte{2}}, {[]byte{3}, []byte{0x26}}, {[]byte{0x20}, []byte{1}}, {[]byte{0x21}, encBytes(key.X.FillBytes(make([]byte, 32)))}, {[]byte{0x22}, encBytes(key.Y.FillBytes(make([]byte, 32)))}}
}
func authHeader(flags byte, count uint32) []byte {
	hash := sha256.Sum256([]byte("alpha.invalid"))
	b := append([]byte{}, hash[:]...)
	b = append(b, flags, 0, 0, 0, 0)
	binary.BigEndian.PutUint32(b[33:], count)
	return b
}
func registrationAuth(id []byte, cose []byte, flags byte) []byte {
	b := authHeader(flags, 7)
	b = append(b, make([]byte, 16)...)
	b = append(b, byte(len(id)>>8), byte(len(id)))
	b = append(b, id...)
	return append(b, cose...)
}
func testID(n int) []byte { return bytes.Repeat([]byte{0x35}, n) }
func attestation(ad []byte) []byte {
	return encMap(testPair{encText("fmt"), encText("none")}, testPair{encText("attStmt"), []byte{0xa0}}, testPair{encText("authData"), encBytes(ad)})
}
func validRegistration() ([]byte, []byte) {
	ad := registrationAuth(testID(16), encMap(cosePairs()...), 0x45)
	return clientJSON("webauthn.create"), attestation(ad)
}
func TestRegistrationOffCurve(t *testing.T) {
	for _, n := range []int64{0, 1} {
		pairs := cosePairs()
		coordinate := big.NewInt(n).FillBytes(make([]byte, 32))
		pairs[3].v, pairs[4].v = encBytes(coordinate), encBytes(coordinate)
		_, err := verifier(t).VerifyRegistration(testChallenge, clientJSON("webauthn.create"), attestation(registrationAuth(testID(16), encMap(pairs...), 0x45)))
		requireCode(t, err, "cose_point")
	}
}

func TestRegistrationBackupEligibleNotBackedUp(t *testing.T) {
	cred, err := verifier(t).VerifyRegistration(testChallenge, clientJSON("webauthn.create"), attestation(registrationAuth(testID(16), encMap(cosePairs()...), 0x4d)))
	if err != nil || !cred.BackupEligible || cred.BackedUp {
		t.Fatalf("BE=1 BS=0: eligible=%v backed=%v err=%v", cred.BackupEligible, cred.BackedUp, err)
	}
}
func TestRegistration(t *testing.T) {
	v := verifier(t)
	cd, ao := validRegistration()
	cred, err := v.VerifyRegistration(testChallenge, cd, ao)
	if err != nil {
		t.Fatal(err)
	}
	key := syntheticKey()
	if !bytes.Equal(cred.ID, testID(16)) || cred.SignCount != 7 || cred.BackupEligible || cred.BackedUp || cred.PublicKey == nil || !cred.PublicKey.Equal(&key.PublicKey) {
		t.Fatalf("wrong credential: %+v", cred)
	}
	for _, n := range []int{16, 1023} {
		if _, e := v.VerifyRegistration(testChallenge, cd, attestation(registrationAuth(testID(n), encMap(cosePairs()...), 0x5d))); e != nil {
			t.Fatalf("ID boundary %d: %v", n, e)
		}
	}
	backed, e := v.VerifyRegistration(testChallenge, cd, attestation(registrationAuth(testID(16), encMap(cosePairs()...), 0x5d)))
	if e != nil || !backed.BackupEligible || !backed.BackedUp {
		t.Fatal("backup flags", e)
	}
	// Returned identity is owned by the credential, never by input buffers.
	for i := range ao {
		ao[i] = 0
	}
	if !bytes.Equal(cred.ID, testID(16)) {
		t.Fatal("credential aliases attestation input")
	}
}
func TestRegistrationRefusals(t *testing.T) {
	v := verifier(t)
	cd, _ := validRegistration()
	good := registrationAuth(testID(16), encMap(cosePairs()...), 0x45)
	cases := []struct {
		name string
		ad   []byte
		code string
	}{
		{"short", good[:36], "auth_short"}, {"attested short", good[:54], "auth_attested_short"},
		{"missing UP", registrationAuth(testID(16), encMap(cosePairs()...), 0x44), "auth_up"}, {"missing UV", registrationAuth(testID(16), encMap(cosePairs()...), 0x41), "auth_uv"},
		{"BS no BE", registrationAuth(testID(16), encMap(cosePairs()...), 0x55), "auth_backup"}, {"ED", registrationAuth(testID(16), encMap(cosePairs()...), 0xc5), "auth_extensions"},
		{"no AT", authHeader(5, 7), "auth_at"}, {"ID below", registrationAuth(testID(15), encMap(cosePairs()...), 0x45), "credential_id"}, {"ID above", registrationAuth(testID(1024), encMap(cosePairs()...), 0x45), "credential_id"},
		{"ID missing", good[:60], "auth_attested_short"}, {"ID one byte missing", good[:70], "auth_attested_short"}, {"trailing", append(append([]byte{}, good...), 0), "cbor_trailing"},
		{"key not map", registrationAuth(testID(16), []byte{0}, 0x45), "cose_shape"},
	}
	wrong := append([]byte{}, good...)
	wrong[0] ^= 1
	cases = append(cases, struct {
		name string
		ad   []byte
		code string
	}{"rp hash", wrong, "auth_rpid"})
	for i := range cosePairs() {
		pairs := cosePairs()
		pairs = append(pairs[:i], pairs[i+1:]...)
		cases = append(cases, struct {
			name string
			ad   []byte
			code string
		}{"missing COSE", registrationAuth(testID(16), encMap(pairs...), 0x45), "cose_shape"})
	}
	extra := append(cosePairs(), testPair{[]byte{4}, []byte{0}})
	cases = append(cases, struct {
		name string
		ad   []byte
		code string
	}{"extra COSE", registrationAuth(testID(16), encMap(extra...), 0x45), "cose_shape"})
	for _, c := range []struct {
		i     int
		value []byte
		code  string
	}{{0, []byte{3}, "cose_kty"}, {1, []byte{0x27}, "cose_alg"}, {2, []byte{2}, "cose_curve"}, {3, encBytes(make([]byte, 31)), "cose_coordinate"}, {4, encBytes(make([]byte, 33)), "cose_coordinate"}, {3, encText(string(make([]byte, 32))), "cose_coordinate"}, {4, []byte{0}, "cose_coordinate"}, {3, encBytes(make([]byte, 32)), "cose_point"}} {
		pairs := cosePairs()
		pairs[c.i].v = c.value
		cases = append(cases, struct {
			name string
			ad   []byte
			code string
		}{"bad COSE", registrationAuth(testID(16), encMap(pairs...), 0x45), c.code})
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, e := v.VerifyRegistration(testChallenge, cd, attestation(c.ad))
			requireCode(t, e, c.code)
		})
	}
	for _, c := range []struct {
		ao   []byte
		code string
	}{
		{[]byte{0}, "attestation_shape"}, {[]byte{0xa0}, "attestation_shape"},
		{encMap(testPair{encText("fmt"), encText("packed")}, testPair{encText("attStmt"), []byte{0xa0}}, testPair{encText("authData"), encBytes(good)}), "attestation_format"},
		{encMap(testPair{encText("fmt"), encText("none")}, testPair{encText("attStmt"), []byte{0}}, testPair{encText("authData"), encBytes(good)}), "attestation_statement"},
		{encMap(testPair{encText("fmt"), encText("none")}, testPair{encText("attStmt"), []byte{0xa1, 0, 0}}, testPair{encText("authData"), encBytes(good)}), "attestation_statement"},
		{encMap(testPair{encText("fmt"), encText("none")}, testPair{encText("attStmt"), []byte{0xa0}}, testPair{encText("authData"), encText("wrong")}), "attestation_authdata"},
		{encMap(testPair{encText("fmt"), encText("none")}, testPair{encText("attStmt"), []byte{0xa0}}, testPair{encText("other"), encBytes(good)}), "attestation_shape"},
	} {
		_, e := v.VerifyRegistration(testChallenge, cd, c.ao)
		requireCode(t, e, c.code)
	}
	_, ao := validRegistration()
	_, e := v.VerifyRegistration(testChallenge, clientJSON("webauthn.get"), ao)
	requireCode(t, e, "client_type")
}
func TestAttestationSizeBoundary(t *testing.T) {
	// At the parser's byte cap the envelope is valid; its payload is deliberately
	// not a valid ceremony. A real credential cannot occupy the full 8 KiB.
	overhead := len(attestation(make([]byte, 8000))) - 8000
	for _, n := range []int{8192, 8193} {
		b := attestation(make([]byte, n-overhead))
		if len(b) != n {
			t.Fatal("fixture size")
		}
		_, err := parseAttestation(b)
		if n == 8192 && err != nil {
			t.Fatal(err)
		}
		if n == 8193 {
			requireCode(t, err, "attestation_size")
		}
	}
}
