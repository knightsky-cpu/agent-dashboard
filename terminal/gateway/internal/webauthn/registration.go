package webauthn

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/binary"
	"math/big"
)

// Credential is the public material retained by the caller after registration.
// Its ID and key coordinates do not alias the input buffers.
type Credential struct {
	ID                       []byte
	PublicKey                *ecdsa.PublicKey
	SignCount                uint32
	BackupEligible, BackedUp bool
}

func textField(v cborValue, key string) cborValue {
	for _, p := range v.pairs {
		if p.key.major == 3 && p.key.text == key {
			return p.value
		}
	}
	return cborValue{major: 255}
}
func integerField(v cborValue, major byte, n uint64) cborValue {
	for _, p := range v.pairs {
		if p.key.major == major && p.key.n == n {
			return p.value
		}
	}
	return cborValue{major: 255}
}
func parseAttestation(b []byte) ([]byte, error) {
	if len(b) > 8192 {
		return nil, fail("attestation_size")
	}
	root, err := decodeCBOR(b)
	if err != nil {
		return nil, err
	}
	if root.major != 5 || len(root.pairs) != 3 {
		return nil, fail("attestation_shape")
	}
	fmt, stmt, ad := textField(root, "fmt"), textField(root, "attStmt"), textField(root, "authData")
	if fmt.major == 255 || stmt.major == 255 || ad.major == 255 {
		return nil, fail("attestation_shape")
	}
	if fmt.major != 3 || fmt.text != "none" {
		return nil, fail("attestation_format")
	}
	if stmt.major != 5 || len(stmt.pairs) != 0 {
		return nil, fail("attestation_statement")
	}
	if ad.major != 2 {
		return nil, fail("attestation_authdata")
	}
	return ad.data, nil
}
func (v *Verifier) checkAuth(b []byte, registration bool) (uint32, byte, error) {
	if len(b) < 37 {
		return 0, 0, fail("auth_short")
	}
	rpHash := sha256.Sum256([]byte(v.config.RPID))
	if !bytes.Equal(b[:32], rpHash[:]) {
		return 0, 0, fail("auth_rpid")
	}
	flags := b[32]
	if flags&1 == 0 {
		return 0, 0, fail("auth_up")
	}
	if flags&4 == 0 {
		return 0, 0, fail("auth_uv")
	}
	if flags&0x10 != 0 && flags&8 == 0 {
		return 0, 0, fail("auth_backup")
	}
	if flags&0x80 != 0 {
		return 0, 0, fail("auth_extensions")
	}
	if (flags&0x40 != 0) != registration {
		return 0, 0, fail("auth_at")
	}
	return binary.BigEndian.Uint32(b[33:37]), flags, nil
}
func parseCOSE(b []byte) (*ecdsa.PublicKey, error) {
	key, err := decodeCBOR(b)
	if err != nil {
		return nil, err
	}
	if key.major != 5 || len(key.pairs) != 5 {
		return nil, fail("cose_shape")
	}
	kty, alg, curve := integerField(key, 0, 1), integerField(key, 0, 3), integerField(key, 1, 0)
	if kty.major != 0 || kty.n != 2 {
		return nil, fail("cose_kty")
	}
	if alg.major != 1 || alg.n != 6 {
		return nil, fail("cose_alg")
	}
	if curve.major != 0 || curve.n != 1 {
		return nil, fail("cose_curve")
	}
	x, y := integerField(key, 1, 1), integerField(key, 1, 2)
	if x.major != 2 || y.major != 2 || len(x.data) != 32 || len(y.data) != 32 {
		return nil, fail("cose_coordinate")
	}
	pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(x.data), Y: new(big.Int).SetBytes(y.data)}
	if !pub.Curve.IsOnCurve(pub.X, pub.Y) {
		return nil, fail("cose_point")
	}
	return pub, nil
}
func (v *Verifier) VerifyRegistration(challenge, clientDataJSON, attestationObject []byte) (Credential, error) {
	if err := v.clientData(challenge, clientDataJSON, "webauthn.create"); err != nil {
		return Credential{}, err
	}
	ad, err := parseAttestation(attestationObject)
	if err != nil {
		return Credential{}, err
	}
	count, flags, err := v.checkAuth(ad, true)
	if err != nil {
		return Credential{}, err
	}
	if len(ad) < 55 {
		return Credential{}, fail("auth_attested_short")
	}
	length := int(binary.BigEndian.Uint16(ad[53:55]))
	if length < 16 || length > 1023 {
		return Credential{}, fail("credential_id")
	}
	if len(ad) < 55+length {
		return Credential{}, fail("auth_attested_short")
	}
	key, err := parseCOSE(ad[55+length:])
	if err != nil {
		return Credential{}, err
	}
	return Credential{ID: bytes.Clone(ad[55 : 55+length]), PublicKey: key, SignCount: count, BackupEligible: flags&8 != 0, BackedUp: flags&0x10 != 0}, nil
}
