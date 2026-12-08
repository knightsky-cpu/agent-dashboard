package webauthn

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
)

// Assertion is the verified state the caller may persist after consuming its
// single-use challenge. High-S signatures are accepted: WebAuthn has no low-S
// rule, and challenge consumption, outside this pure package, prevents replay.
type Assertion struct {
	SignCount uint32
	BackedUp  bool
}

func (v *Verifier) VerifyAssertion(challenge []byte, stored Credential, credentialID, clientDataJSON, authenticatorData, signature []byte) (Assertion, error) {
	if err := v.clientData(challenge, clientDataJSON, "webauthn.get"); err != nil {
		return Assertion{}, err
	}
	if len(credentialID) < 16 || len(credentialID) > 1023 || !bytes.Equal(credentialID, stored.ID) {
		return Assertion{}, fail("credential_id")
	}
	count, flags, err := v.checkAuth(authenticatorData, false)
	if err != nil {
		return Assertion{}, err
	}
	if len(authenticatorData) != 37 {
		return Assertion{}, fail("auth_trailing")
	}
	key := stored.PublicKey
	if key == nil || key.Curve != elliptic.P256() || key.X == nil || key.Y == nil || !elliptic.P256().IsOnCurve(key.X, key.Y) {
		return Assertion{}, fail("stored_key")
	}
	clientHash := sha256.Sum256(clientDataJSON)
	h := sha256.New()
	h.Write(authenticatorData)
	h.Write(clientHash[:])
	digest := h.Sum(nil)
	// VerifyASN1 requires strict DER, including minimal, positive integers and no
	// trailing data. Both the original JSON bytes and authData are authenticated.
	if !ecdsa.VerifyASN1(key, digest, signature) {
		return Assertion{}, fail("signature")
	}
	if (count != 0 || stored.SignCount != 0) && count <= stored.SignCount {
		return Assertion{}, fail("sign_count")
	}
	return Assertion{SignCount: count, BackedUp: flags&0x10 != 0}, nil
}
