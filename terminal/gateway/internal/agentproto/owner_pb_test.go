package agentproto

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// PB: the owner keys, proofs and statements (docs/briefs/pb-owner-pass.md).
// Every key here is generated for the test; nothing is a real reading.

const pbOrigin = "https://hub.example.test:8443"

func pbB64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func pbKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func pbPoint(k *ecdsa.PrivateKey) []byte { return MarshalPublic(&k.PublicKey) }

// pbDeviceProof signs the device-key message over C = SHA-256(statement).
func pbDeviceProof(t *testing.T, k *ecdsa.PrivateKey, origin string, statement []byte) OwnerProof {
	t.Helper()
	c := sha256.Sum256(statement)
	msg := "lab-term-devicekey-v1\nassert\n" + origin + "\n" + pbB64(c[:])
	h := sha256.Sum256([]byte(msg))
	sig, err := ecdsa.SignASN1(rand.Reader, k, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return OwnerProof{Kind: "devicekey", PublicKey: pbB64(pbPoint(k)), Signature: pbB64(sig)}
}

type pbAssertion struct {
	typ, origin, rpID string
	flags             byte
	count             uint32
	challenge         []byte // nil: C of the statement
}

// pbPasskeyProof makes a WebAuthn assertion whose challenge is C.
func pbPasskeyProof(t *testing.T, k *ecdsa.PrivateKey, id []byte, statement []byte, o pbAssertion) OwnerProof {
	t.Helper()
	c := sha256.Sum256(statement)
	ch := c[:]
	if o.challenge != nil {
		ch = o.challenge
	}
	if o.typ == "" {
		o.typ = "webauthn.get"
	}
	if o.origin == "" {
		o.origin = pbOrigin
	}
	if o.rpID == "" {
		o.rpID = "hub.example.test"
	}
	if o.flags == 0 {
		o.flags = 0x05
	}
	cd, _ := json.Marshal(map[string]any{"type": o.typ, "challenge": pbB64(ch), "origin": o.origin})
	rp := sha256.Sum256([]byte(o.rpID))
	ad := append(append([]byte{}, rp[:]...), o.flags, 0, 0, 0, 0)
	binary.BigEndian.PutUint32(ad[33:], o.count)
	cdh := sha256.Sum256(cd)
	digest := sha256.Sum256(append(append([]byte{}, ad...), cdh[:]...))
	sig, err := ecdsa.SignASN1(rand.Reader, k, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return OwnerProof{Kind: "passkey", CredentialID: pbB64(id), ClientDataJSON: pbB64(cd), AuthenticatorData: pbB64(ad), Signature: pbB64(sig)}
}

func pbCredID() []byte {
	id := make([]byte, 20)
	rand.Read(id)
	return id
}

func TestPBOwnerKeyCanonical(t *testing.T) {
	k := pbKey(t)
	pub := pbB64(pbPoint(k))
	id := pbCredID()
	got, err := DeviceKeyOwner(pbPoint(k)).Canonical()
	if err != nil || string(got) != `{"kind":"devicekey","publicKey":"`+pub+`"}` {
		t.Fatalf("devicekey canonical %s %v", got, err)
	}
	got, err = PasskeyOwner(id, pbPoint(k)).Canonical()
	if err != nil || string(got) != `{"kind":"passkey","credentialId":"`+pbB64(id)+`","publicKey":"`+pub+`"}` {
		t.Fatalf("passkey canonical %s %v", got, err)
	}
	notOnCurve := pbPoint(k)
	notOnCurve[64] ^= 1
	bad := []OwnerKey{
		{Kind: "devicekey", PublicKey: pub, CredentialID: pbB64(id)}, // a device key names no credential
		{Kind: "passkey", PublicKey: pub},                            // a passkey must name one
		{Kind: "passkey", PublicKey: pub, CredentialID: pbB64(make([]byte, 15))},
		{Kind: "passkey", PublicKey: pub, CredentialID: pbB64(make([]byte, 1024))},
		{Kind: "passkey", PublicKey: pub, CredentialID: pbB64(id) + "="},
		{Kind: "devicekey", PublicKey: pub + "="},
		{Kind: "devicekey", PublicKey: pbB64(pbPoint(k)[:64])},
		{Kind: "devicekey", PublicKey: pbB64(notOnCurve)},
		{Kind: "rsa", PublicKey: pub},
		{Kind: "", PublicKey: pub},
	}
	for i, b := range bad {
		if _, err := b.Canonical(); err == nil {
			t.Errorf("bad key %d accepted: %+v", i, b)
		}
	}
	// Bounds that are allowed: 16 and 1023 credential bytes.
	for _, n := range []int{16, 1023} {
		if _, err := PasskeyOwner(make([]byte, n), pbPoint(k)).Canonical(); err != nil {
			t.Errorf("credential of %d bytes refused", n)
		}
	}
}

func TestPBDeviceKeyMessageBytes(t *testing.T) {
	c := []byte{0xfb, 0xff, 0x01}
	if got := string(DeviceKeyMessage(pbOrigin, c)); got != "lab-term-devicekey-v1\nassert\nhttps://hub.example.test:8443\n-_8B" {
		t.Fatalf("device-key message %q", got)
	}
}

func TestPBPassStatementBytesAndParse(t *testing.T) {
	session := pbKey(t)
	nonce := make([]byte, 32)
	nonce[0], nonce[31] = 0xfb, 0xff
	s, err := PassStatement(pbOrigin, pbPoint(session), 1767225600000, nonce)
	want := "lab-term-pass-v1\nhttps://hub.example.test:8443\n" + pbB64(pbPoint(session)) + "\n1767225600000\n" + pbB64(nonce)
	if err != nil || s != want {
		t.Fatalf("pass statement\n%q\nwant\n%q (%v)", s, want, err)
	}
	p, err := ParsePass(s)
	if err != nil || p.Origin != pbOrigin || p.Expires != 1767225600000 || string(p.Nonce) != string(nonce) || !p.SessionKey.Equal(&session.PublicKey) {
		t.Fatalf("parse %+v %v", p, err)
	}
	if _, err := PassStatement("http://hub.example.test", pbPoint(session), 1, nonce); err == nil {
		t.Error("an http origin built a pass")
	}
	if _, err := PassStatement(pbOrigin, pbPoint(session), 1, nonce[:31]); err == nil {
		t.Error("a 31-byte nonce built a pass")
	}
	key := pbB64(pbPoint(session))
	n := pbB64(nonce)
	bad := []string{
		"",
		"lab-term-pass-v2\n" + pbOrigin + "\n" + key + "\n1\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n1\n" + n + "\n",
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n1",
		"lab-term-pass-v1\nhttp://hub.example.test\n" + key + "\n1\n" + n,
		"lab-term-pass-v1\nhttps://\n" + key + "\n1\n" + n,
		"lab-term-pass-v1\nhttps://hub.example.test/x\n" + key + "\n1\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "=\n1\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + pbB64(make([]byte, 65)) + "\n1\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n01\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n+1\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n-1\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n0\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n1x\n" + n,
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n1\n" + pbB64(nonce[:31]),
		"lab-term-pass-v1\n" + pbOrigin + "\n" + key + "\n1\n" + n + "=",
		"lab-term-pass-v1\r\n" + pbOrigin + "\n" + key + "\n1\n" + n,
	}
	for i, b := range bad {
		if _, err := ParsePass(b); err == nil {
			t.Errorf("bad pass %d parsed: %q", i, b)
		}
	}
}

func TestPBPassCurrentBounds(t *testing.T) {
	now := time.UnixMilli(1767225600000)
	p := Pass{Expires: now.UnixMilli()}
	if p.Current(now) {
		t.Error("a pass that expires now is current")
	}
	p.Expires = now.UnixMilli() + 1
	if !p.Current(now) {
		t.Error("a pass 1 ms ahead is not current")
	}
	p.Expires = now.Add(12*time.Hour + 2*time.Minute).UnixMilli()
	if !p.Current(now) {
		t.Error("a pass exactly 12 h 2 min ahead is not current")
	}
	p.Expires++
	if p.Current(now) {
		t.Error("a pass past 12 h 2 min ahead is current")
	}
}

func TestPBEndorseStatementBytes(t *testing.T) {
	k := pbKey(t)
	id := pbCredID()
	key := PasskeyOwner(id, pbPoint(k))
	s, err := EndorseStatement(pbOrigin, key)
	want := "lab-term-endorse-v1\nhttps://hub.example.test:8443\n{\"kind\":\"passkey\",\"credentialId\":\"" + pbB64(id) + "\",\"publicKey\":\"" + pbB64(pbPoint(k)) + "\"}"
	if err != nil || string(s) != want {
		t.Fatalf("endorse\n%q\nwant\n%q", s, want)
	}
	if _, err := EndorseStatement(pbOrigin, OwnerKey{Kind: "passkey", PublicKey: key.PublicKey}); err == nil {
		t.Error("an invalid key built an endorse statement")
	}
	if _, err := EndorseStatement("https://a b", key); err == nil {
		t.Error("a bad origin built an endorse statement")
	}
}

func TestPBTabStatementBytes(t *testing.T) {
	nonce := make([]byte, 16)
	nonce[0] = 0xfb
	s, err := TabStatement(pbOrigin, "attach", "bravo", "lab-term-1", nonce, 1767225600123)
	want := "lab-term-tab-v1\nhttps://hub.example.test:8443\nattach\nbravo\nlab-term-1\n" + pbB64(nonce) + "\n1767225600123"
	if err != nil || string(s) != want {
		t.Fatalf("tab\n%q\nwant\n%q", s, want)
	}
	if s, err := TabStatement(pbOrigin, "end", "bravo", "lab-term-1", nonce, 5); err != nil || !strings.HasSuffix(string(s), "\n5") || !strings.Contains(string(s), "\nend\n") {
		t.Fatalf("end tab %q %v", s, err)
	}
	for i, c := range []struct {
		purpose, machine, shell string
		nonce                   []byte
	}{
		{"create", "bravo", "lab-term-1", nonce},
		{"attach", "bra\nvo", "lab-term-1", nonce},
		{"attach", "bravo", "lab-term-1\nx", nonce},
		{"attach", "bravo", "other", nonce},
		{"attach", "bravo", "lab-term-1", nonce[:15]},
	} {
		if _, err := TabStatement(pbOrigin, c.purpose, c.machine, c.shell, c.nonce, 1); err == nil {
			t.Errorf("bad tab %d built", i)
		}
	}
}

// signTab signs a tab statement in raw r||s, as WebCrypto does.
func signTab(t *testing.T, k *ecdsa.PrivateKey, statement []byte) string {
	t.Helper()
	h := sha256.Sum256(statement)
	r, s, err := ecdsa.Sign(rand.Reader, k, h[:])
	if err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, 64)
	r.FillBytes(raw[:32])
	s.FillBytes(raw[32:])
	return pbB64(raw)
}

func TestPBVerifyTab(t *testing.T) {
	session := pbKey(t)
	pass := Pass{Origin: pbOrigin, SessionKey: &session.PublicKey}
	nonce := make([]byte, 16)
	rand.Read(nonce)
	st, _ := TabStatement(pbOrigin, "attach", "bravo", "lab-term-1", nonce, 1000)
	tab := Tab{Nonce: pbB64(nonce), Ts: 1000, Signature: signTab(t, session, st)}
	if !VerifyTab(pass, "attach", "bravo", "lab-term-1", tab) {
		t.Fatal("a good tab does not verify")
	}
	// Each field the statement binds: purpose, machine, shell, nonce, time.
	if VerifyTab(pass, "end", "bravo", "lab-term-1", tab) {
		t.Error("purpose not bound")
	}
	if VerifyTab(pass, "attach", "charlie", "lab-term-1", tab) {
		t.Error("machine not bound")
	}
	if VerifyTab(pass, "attach", "bravo", "lab-term-2", tab) {
		t.Error("shell not bound")
	}
	other := tab
	other.Ts++
	if VerifyTab(pass, "attach", "bravo", "lab-term-1", other) {
		t.Error("time not bound")
	}
	other = tab
	other.Nonce = pbB64(make([]byte, 16))
	if VerifyTab(pass, "attach", "bravo", "lab-term-1", other) {
		t.Error("nonce not bound")
	}
	// The origin is the pass's.
	moved := pass
	moved.Origin = "https://other.example.test"
	if VerifyTab(moved, "attach", "bravo", "lab-term-1", tab) {
		t.Error("origin not bound")
	}
	// Another session key.
	if VerifyTab(Pass{Origin: pbOrigin, SessionKey: &pbKey(t).PublicKey}, "attach", "bravo", "lab-term-1", tab) {
		t.Error("another session key verified the tab")
	}
	// Only raw 64-byte r||s: DER and padded forms are refused.
	h := sha256.Sum256(st)
	der, _ := ecdsa.SignASN1(rand.Reader, session, h[:])
	other = tab
	other.Signature = pbB64(der)
	if VerifyTab(pass, "attach", "bravo", "lab-term-1", other) {
		t.Error("a DER signature verified")
	}
	other.Signature = tab.Signature + "AA"
	if VerifyTab(pass, "attach", "bravo", "lab-term-1", other) {
		t.Error("a long signature verified")
	}
	other.Signature = tab.Signature + "="
	if VerifyTab(pass, "attach", "bravo", "lab-term-1", other) {
		t.Error("a padded signature verified")
	}
	// r || 0x00 || s is 65 bytes with the same values: still refused.
	raw, _ := b64.Strict().DecodeString(tab.Signature)
	other.Signature = pbB64(append(append(append([]byte{}, raw[:32]...), 0), raw[32:]...))
	if VerifyTab(pass, "attach", "bravo", "lab-term-1", other) {
		t.Error("a 65-byte signature with a zero-padded s verified")
	}
	if VerifyTab(Pass{Origin: pbOrigin}, "attach", "bravo", "lab-term-1", tab) {
		t.Error("a pass with no session key verified a tab")
	}
}

func TestPBDeviceKeyProof(t *testing.T) {
	k := pbKey(t)
	key := DeviceKeyOwner(pbPoint(k))
	st := []byte("lab-term-pass-v1\nanything")
	proof := pbDeviceProof(t, k, pbOrigin, st)
	if !VerifyOwnerProof(pbOrigin, key, proof, st) {
		t.Fatal("a good device-key proof does not verify")
	}
	if VerifyOwnerProof(pbOrigin, key, proof, append(st, 'x')) {
		t.Error("another statement verified")
	}
	if VerifyOwnerProof("https://other.example.test", key, proof, st) {
		t.Error("another origin verified")
	}
	if VerifyOwnerProof(pbOrigin, DeviceKeyOwner(pbPoint(pbKey(t))), proof, st) {
		t.Error("the proof verified for another key")
	}
	// The proof must name the key, and carry nothing of a passkey.
	p := proof
	p.Kind = "passkey"
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a passkey-kind proof verified for a device key")
	}
	p = proof
	p.CredentialID = pbB64(pbCredID())
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a device-key proof with a credential id verified")
	}
	p = proof
	p.ClientDataJSON = pbB64([]byte("{}"))
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a device-key proof with client data verified")
	}
	p = proof
	p.AuthenticatorData = pbB64(make([]byte, 37))
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a device-key proof with authenticator data verified")
	}
	p = proof
	p.PublicKey = pbB64(pbPoint(pbKey(t)))
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a proof naming another key verified")
	}
	p = proof
	p.Signature += "="
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a non-canonical signature verified")
	}
	// The register ceremony's message is not an owner proof.
	c := sha256.Sum256(st)
	h := sha256.Sum256([]byte("lab-term-devicekey-v1\nregister\n" + pbOrigin + "\n" + pbB64(c[:])))
	sig, _ := ecdsa.SignASN1(rand.Reader, k, h[:])
	p = proof
	p.Signature = pbB64(sig)
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a register signature verified as an owner proof")
	}
	// A signature over the statement itself, not over C's message, fails.
	hs := sha256.Sum256(st)
	sig, _ = ecdsa.SignASN1(rand.Reader, k, hs[:])
	p.Signature = pbB64(sig)
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a bare signature verified as an owner proof")
	}
	// An invalid key never verifies.
	if VerifyOwnerProof(pbOrigin, OwnerKey{Kind: "devicekey", PublicKey: key.PublicKey, CredentialID: pbB64(pbCredID())}, proof, st) {
		t.Error("an invalid key verified")
	}
}

func TestPBPasskeyProof(t *testing.T) {
	k := pbKey(t)
	id := pbCredID()
	key := PasskeyOwner(id, pbPoint(k))
	st := []byte("lab-term-endorse-v1\nanything")
	proof := pbPasskeyProof(t, k, id, st, pbAssertion{})
	if !VerifyOwnerProof(pbOrigin, key, proof, st) {
		t.Fatal("a good passkey proof does not verify")
	}
	// No sign-counter check: any count verifies.
	if !VerifyOwnerProof(pbOrigin, key, pbPasskeyProof(t, k, id, st, pbAssertion{count: 7}), st) {
		t.Error("a counted assertion was refused")
	}
	// The origin and its host as RP ID; an origin without a port too.
	if !VerifyOwnerProof("https://hub.example.test", key, pbPasskeyProof(t, k, id, st, pbAssertion{origin: "https://hub.example.test"}), st) {
		t.Error("an origin without a port was refused")
	}
	cases := map[string]OwnerProof{
		"statement":   pbPasskeyProof(t, k, id, append(st, 'x'), pbAssertion{}),
		"type":        pbPasskeyProof(t, k, id, st, pbAssertion{typ: "webauthn.create"}),
		"origin":      pbPasskeyProof(t, k, id, st, pbAssertion{origin: "https://other.example.test:8443"}),
		"rp id":       pbPasskeyProof(t, k, id, st, pbAssertion{rpID: "other.example.test"}),
		"no UP":       pbPasskeyProof(t, k, id, st, pbAssertion{flags: 0x04}),
		"no UV":       pbPasskeyProof(t, k, id, st, pbAssertion{flags: 0x01}),
		"raw S":       pbPasskeyProof(t, k, id, st, pbAssertion{challenge: st}),
		"another key": pbPasskeyProof(t, pbKey(t), id, st, pbAssertion{}),
	}
	for name, p := range cases {
		if VerifyOwnerProof(pbOrigin, key, p, st) {
			t.Errorf("%s: verified", name)
		}
	}
	p := proof
	p.CredentialID = pbB64(pbCredID())
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a proof naming another credential verified")
	}
	p = proof
	p.Kind = "devicekey"
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a devicekey-kind proof verified for a passkey")
	}
	p = proof
	p.PublicKey = key.PublicKey
	if VerifyOwnerProof(pbOrigin, key, p, st) {
		t.Error("a passkey proof carrying a public key verified")
	}
	// The RP ID is the enrolled origin's own host.
	if !VerifyOwnerProof("https://other.example.test", key, pbPasskeyProof(t, k, id, st, pbAssertion{origin: "https://other.example.test", rpID: "other.example.test"}), st) {
		t.Error("another hub's own host was refused as its RP ID")
	}
	// A host the verifier refuses as an RP ID never verifies a passkey.
	if VerifyOwnerProof("https://127.0.0.1:8443", key, pbPasskeyProof(t, k, id, st, pbAssertion{origin: "https://127.0.0.1:8443", rpID: "127.0.0.1"}), st) {
		t.Error("an IP-address origin verified a passkey")
	}
}

func TestPBProofNames(t *testing.T) {
	k := pbKey(t)
	id := pbCredID()
	dk, pk := DeviceKeyOwner(pbPoint(k)), PasskeyOwner(id, pbPoint(k))
	dp := OwnerProof{Kind: "devicekey", PublicKey: dk.PublicKey}
	pp := OwnerProof{Kind: "passkey", CredentialID: pk.CredentialID}
	if !dp.Names(dk) || dp.Names(pk) || !pp.Names(pk) || pp.Names(dk) {
		t.Fatal("Names")
	}
	if (OwnerProof{Kind: "devicekey", PublicKey: pbB64(pbPoint(pbKey(t)))}).Names(dk) {
		t.Error("another device key named")
	}
	if (OwnerProof{Kind: "passkey", CredentialID: pbB64(pbCredID())}).Names(pk) {
		t.Error("another credential named")
	}
}

func TestPBFingerprint(t *testing.T) {
	a, b := DeviceKeyOwner(pbPoint(pbKey(t))), PasskeyOwner(pbCredID(), pbPoint(pbKey(t)))
	ab, ba := Fingerprint([]OwnerKey{a, b}), Fingerprint([]OwnerKey{b, a})
	if ab != ba || !ValidOwnerStatus(ab) || !strings.HasPrefix(ab, "2:") {
		t.Fatalf("fingerprint %q %q", ab, ba)
	}
	if Fingerprint([]OwnerKey{a}) == ab || !strings.HasPrefix(Fingerprint([]OwnerKey{a}), "1:") {
		t.Error("fingerprint of one key")
	}
	// The fingerprint is SHA-256 of the sorted canonical keys, one per line.
	ca, _ := a.Canonical()
	cb, _ := b.Canonical()
	lines := []string{string(ca), string(cb)}
	if lines[1] < lines[0] {
		lines[0], lines[1] = lines[1], lines[0]
	}
	h := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	if want := "2:" + hex.EncodeToString(h[:4]); ab != want {
		t.Fatalf("fingerprint %q want %q", ab, want)
	}
	empty := sha256.Sum256(nil)
	if got := Fingerprint(nil); got != "0:"+hex.EncodeToString(empty[:4]) {
		t.Fatalf("empty fingerprint %q", got)
	}
	for _, s := range []string{"", "1:", "1:abc", "1:ABCDEF01", "01:abcdef01", "-1:abcdef01", "1:abcdef012", "12345:abcdef01", "1 :abcdef01", "x:abcdef01"} {
		if ValidOwnerStatus(s) {
			t.Errorf("status %q valid", s)
		}
	}
	for _, s := range []string{"0:00000000", "9999:abcdef01"} {
		if !ValidOwnerStatus(s) {
			t.Errorf("status %q invalid", s)
		}
	}
}

func TestPBFrameStrict(t *testing.T) {
	good := []string{
		`{"type":"attach","id":"1","name":"lab-term-1","pass":"p","proof":{"kind":"devicekey","publicKey":"A","signature":"B"},"tab":{"nonce":"n","ts":5,"signature":"s"}}`,
		`{"type":"owners","owners":{"keys":[{"kind":"devicekey","publicKey":"A"}],"endorsements":[{"key":{"kind":"passkey","credentialId":"C","publicKey":"A"},"by":{"kind":"devicekey","publicKey":"A"},"proof":{"kind":"passkey","credentialId":"C","clientDataJSON":"D","authenticatorData":"E","signature":"F"}}]}}`,
		`{"type":"hello","machine":"alpha","signature":"x","owner":"1:abcdef01"}`,
	}
	for _, g := range good {
		if _, err := Decode([]byte(g)); err != nil {
			t.Errorf("refused %s", g)
		}
	}
	f, _ := Decode([]byte(good[0]))
	if f.Pass != "p" || f.Proof == nil || f.Proof.Signature != "B" || f.Tab == nil || f.Tab.Ts != 5 || f.Tab.Nonce != "n" {
		t.Fatalf("decoded %+v", f)
	}
	o, _ := Decode([]byte(good[1]))
	if o.Owners == nil || len(o.Owners.Keys) != 1 || len(o.Owners.Endorsements) != 1 || o.Owners.Endorsements[0].Proof.AuthenticatorData != "E" {
		t.Fatalf("owners %+v", o)
	}
	bad := []string{
		`{"type":"attach","proof":{"kind":"devicekey","extra":1}}`,
		`{"type":"attach","tab":{"nonce":"n","ts":5,"signature":"s","x":1}}`,
		`{"type":"attach","tab":{"nonce":"n","ts":"5","signature":"s"}}`,
		`{"type":"attach","tab":{"nonce":"n","ts":5.5,"signature":"s"}}`,
		`{"type":"attach","tab":[]}`,
		`{"type":"attach","pass":5}`,
		`{"type":"attach","proof":"x"}`,
		`{"type":"owners","owners":{"keys":[],"endorsements":[],"x":1}}`,
		`{"type":"owners","owners":{"keys":[{"kind":"devicekey","publicKey":"A","x":1}]}}`,
		`{"type":"owners","owners":{"endorsements":[{"key":{},"by":{},"proof":{},"x":1}]}}`,
		`{"type":"owners","owners":{"keys":{}}}`,
		`{"type":"hello","owner":1}`,
	}
	for _, b := range bad {
		if _, err := Decode([]byte(b)); err == nil {
			t.Errorf("accepted %s", b)
		}
	}
	// The size cap still applies to the new frame.
	big := `{"type":"owners","owners":{"keys":[` + strings.Repeat(`{"kind":"devicekey","publicKey":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},`, 700) + `{"kind":"devicekey","publicKey":"A"}]}}`
	if len(big) <= MaxFrame {
		t.Fatal("test frame too small")
	}
	if _, err := Decode([]byte(big)); err == nil {
		t.Error("an owners frame over the cap was accepted")
	}
	// An owners frame always encodes keys and endorsements, never null.
	if got := string(Encode(Frame{Type: "owners", Owners: &Owners{Keys: []OwnerKey{}, Endorsements: []Endorsement{}}})); got != `{"type":"owners","owners":{"keys":[],"endorsements":[]}}` {
		t.Fatalf("owners encoding %s", got)
	}
}
