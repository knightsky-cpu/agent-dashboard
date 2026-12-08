package api

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math/big"
)

const origin = "https://alpha.invalid"

func key(seed byte) *ecdsa.PrivateKey {
	h := sha256.Sum256([]byte{seed})
	d := new(big.Int).SetBytes(h[:])
	n := elliptic.P256().Params().N
	d.Mod(d, new(big.Int).Sub(n, big.NewInt(1)))
	d.Add(d, big.NewInt(1))
	x, y := elliptic.P256().ScalarBaseMult(d.Bytes())
	return &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, D: d}
}

// A fixed nonce is confined to synthetic fixtures; never use it for real keys.
func sign(k *ecdsa.PrivateKey, msg []byte) []byte {
	h := sha256.Sum256(msg)
	n := k.Curve.Params().N
	nonce := big.NewInt(37)
	x, _ := k.Curve.ScalarBaseMult(nonce.Bytes())
	r := new(big.Int).Mod(x, n)
	s := new(big.Int).Mul(r, k.D)
	s.Add(s, new(big.Int).SetBytes(h[:]))
	s.Mul(s, new(big.Int).ModInverse(nonce, n))
	s.Mod(s, n)
	out, _ := asn1.Marshal(struct{ R, S *big.Int }{r, s})
	return out
}
func cborHead(major byte, n int) []byte {
	if n < 24 {
		return []byte{major<<5 | byte(n)}
	}
	if n < 256 {
		return []byte{major<<5 | 24, byte(n)}
	}
	return []byte{major<<5 | 25, byte(n >> 8), byte(n)}
}
func cb(major byte, b []byte) []byte { return append(cborHead(major, len(b)), b...) }
func client(kind string, ch []byte) []byte {
	b, _ := json.Marshal(map[string]any{"type": kind, "origin": origin, "challenge": base64.RawURLEncoding.EncodeToString(ch)})
	return b
}
func auth(count uint32, flags byte) []byte {
	h := sha256.Sum256([]byte("alpha.invalid"))
	b := append(h[:], flags, 0, 0, 0, 0)
	binary.BigEndian.PutUint32(b[33:], count)
	return b
}
func registration(seed byte, ch []byte) ([]byte, []byte) {
	k := key(seed)
	id := bytes.Repeat([]byte{seed}, 16)
	cose := []byte{0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21}
	cose = append(cose, cb(2, k.X.FillBytes(make([]byte, 32)))...)
	cose = append(cose, 0x22)
	cose = append(cose, cb(2, k.Y.FillBytes(make([]byte, 32)))...)
	ad := append(auth(0, 0x45), make([]byte, 16)...)
	ad = append(ad, 0, 16)
	ad = append(ad, id...)
	ad = append(ad, cose...)
	ao := []byte{0xa3}
	ao = append(ao, cb(3, []byte("fmt"))...)
	ao = append(ao, cb(3, []byte("none"))...)
	ao = append(ao, cb(3, []byte("attStmt"))...)
	ao = append(ao, 0xa0)
	ao = append(ao, cb(3, []byte("authData"))...)
	ao = append(ao, cb(2, ad)...)
	return client("webauthn.create", ch), ao
}
func assertion(seed byte, ch []byte, count uint32) (id, cd, ad, sig []byte) {
	id = bytes.Repeat([]byte{seed}, 16)
	cd = client("webauthn.get", ch)
	ad = auth(count, 5)
	h := sha256.Sum256(cd)
	sig = sign(key(seed), append(bytes.Clone(ad), h[:]...))
	return
}
