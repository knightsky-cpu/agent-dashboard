package agentproto

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// PBc (docs/briefs/pbc-purpose-signing.md): purpose-tagged device-key
// messages, the version 2 approve statement, the 1 h 2 min pass, and the
// vectors shared with the iOS and web lanes (testdata/pbc-vectors.json).

// pbcProof signs the version 2 device-key message for purpose over
// C = SHA-256(statement).
func pbcProof(t *testing.T, k *ecdsa.PrivateKey, purpose, origin string, statement []byte) OwnerProof {
	t.Helper()
	c := sha256.Sum256(statement)
	msg := "lab-term-devicekey-v2\n" + purpose + "\n" + origin + "\n" + pbB64(c[:])
	h := sha256.Sum256([]byte(msg))
	sig, err := ecdsa.SignASN1(rand.Reader, k, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return OwnerProof{Kind: "devicekey", PublicKey: pbB64(pbPoint(k)), Signature: pbB64(sig)}
}

func TestPBCDeviceKeyMessageV2Bytes(t *testing.T) {
	c := []byte{0xfb, 0xff, 0x01}
	if got := string(DeviceKeyMessageV2("unlock", pbOrigin, c)); got != "lab-term-devicekey-v2\nunlock\nhttps://hub.example.test:8443\n-_8B" {
		t.Fatalf("unlock message %q", got)
	}
	if got := string(DeviceKeyMessageV2("approve", pbOrigin, c)); got != "lab-term-devicekey-v2\napprove\nhttps://hub.example.test:8443\n-_8B" {
		t.Fatalf("approve message %q", got)
	}
	if PurposeUnlock != "unlock" || PurposeApprove != "approve" {
		t.Fatal("purpose names")
	}
}

func TestPBCEndorseStatementV2(t *testing.T) {
	k := pbKey(t)
	key := DeviceKeyOwner(pbPoint(k))
	s, err := EndorseStatementV2(pbOrigin, key, "lane-2 tablet")
	want := "lab-term-endorse-v2\nhttps://hub.example.test:8443\n{\"kind\":\"devicekey\",\"publicKey\":\"" + pbB64(pbPoint(k)) + "\"}\nlane-2 tablet"
	if err != nil || string(s) != want {
		t.Fatalf("endorse v2\n%q\nwant\n%q", s, want)
	}
	if _, err := EndorseStatementV2(pbOrigin, OwnerKey{Kind: "passkey", PublicKey: key.PublicKey}, "lane-2"); err == nil {
		t.Error("an invalid key built a statement")
	}
	if _, err := EndorseStatementV2("https://a b", key, "lane-2"); err == nil {
		t.Error("a bad origin built a statement")
	}
	for _, label := range []string{"", strings.Repeat("x", 41), "a\nb", "a\rb", "café", "a/b"} {
		if _, err := EndorseStatementV2(pbOrigin, key, label); err == nil {
			t.Errorf("label %q built a statement", label)
		}
	}
	if _, err := EndorseStatementV2(pbOrigin, key, strings.Repeat("x", 40)); err != nil {
		t.Error("a 40-character label refused")
	}
}

// The hub's validLabel rules: 1 to 40 of A-Z a-z 0-9 space . _ -.
func TestPBCValidLabel(t *testing.T) {
	for _, l := range []string{"a", "Z", "0", "9", " ", ".", "_", "-", strings.Repeat("x", 40)} {
		if !ValidLabel(l) {
			t.Errorf("%q refused", l)
		}
	}
	for _, l := range []string{"", strings.Repeat("x", 41), "\n", "\t", "/", ":", "@", "[", "`", "{", "é", "\x00"} {
		if ValidLabel(l) {
			t.Errorf("%q accepted", l)
		}
	}
}

// Purpose separation: an unlock signature never approves, an approve
// signature never unlocks, and version 1 never passes either.
func TestPBCPurposeSeparation(t *testing.T) {
	k := pbKey(t)
	key := DeviceKeyOwner(pbPoint(k))
	target := DeviceKeyOwner(pbPoint(pbKey(t)))
	pass, err := PassStatement(pbOrigin, pbPoint(pbKey(t)), 1767229200000, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	endorse, err := EndorseStatementV2(pbOrigin, target, "lane-2")
	if err != nil {
		t.Fatal(err)
	}
	unlock := pbcProof(t, k, "unlock", pbOrigin, []byte(pass))
	approve := pbcProof(t, k, "approve", pbOrigin, endorse)
	if !VerifyOwnerProof(PurposeUnlock, pbOrigin, key, unlock, []byte(pass)) {
		t.Fatal("a good unlock proof refused")
	}
	if !VerifyOwnerProof(PurposeApprove, pbOrigin, key, approve, endorse) {
		t.Fatal("a good approve proof refused")
	}
	// The other purpose over the same statement.
	if VerifyOwnerProof(PurposeApprove, pbOrigin, key, pbcProof(t, k, "unlock", pbOrigin, endorse), endorse) {
		t.Error("an unlock signature over an endorse statement approved")
	}
	if VerifyOwnerProof(PurposeUnlock, pbOrigin, key, pbcProof(t, k, "approve", pbOrigin, []byte(pass)), []byte(pass)) {
		t.Error("an approve signature over a pass unlocked")
	}
	// The right signature checked for the wrong purpose.
	if VerifyOwnerProof(PurposeApprove, pbOrigin, key, unlock, []byte(pass)) || VerifyOwnerProof(PurposeUnlock, pbOrigin, key, approve, endorse) {
		t.Error("a proof verified for the other purpose")
	}
	// Version 1 (the old assert message) passes neither.
	if VerifyOwnerProof(PurposeUnlock, pbOrigin, key, pbDeviceProof(t, k, pbOrigin, []byte(pass)), []byte(pass)) {
		t.Error("a version 1 proof unlocked")
	}
	if VerifyOwnerProof(PurposeApprove, pbOrigin, key, pbDeviceProof(t, k, pbOrigin, endorse), endorse) {
		t.Error("a version 1 proof approved")
	}
	// No other purpose verifies anything.
	for _, purpose := range []string{"", "assert", "register", "Unlock", "approve\n"} {
		if VerifyOwnerProof(purpose, pbOrigin, key, pbcProof(t, k, purpose, pbOrigin, endorse), endorse) {
			t.Errorf("purpose %q verified", purpose)
		}
	}
}

// Passkeys unlock as before, and never approve.
func TestPBCPasskeyNeverApproves(t *testing.T) {
	k := pbKey(t)
	id := pbCredID()
	key := PasskeyOwner(id, pbPoint(k))
	pass, _ := PassStatement(pbOrigin, pbPoint(pbKey(t)), 1767229200000, make([]byte, 32))
	if !VerifyOwnerProof(PurposeUnlock, pbOrigin, key, pbPasskeyProof(t, k, id, []byte(pass), pbAssertion{}), []byte(pass)) {
		t.Fatal("a passkey unlock refused")
	}
	endorse, _ := EndorseStatementV2(pbOrigin, DeviceKeyOwner(pbPoint(pbKey(t))), "lane-2")
	if VerifyOwnerProof(PurposeApprove, pbOrigin, key, pbPasskeyProof(t, k, id, endorse, pbAssertion{}), endorse) {
		t.Error("a passkey approved")
	}
}

func TestPBCPassAhead(t *testing.T) {
	if PassAhead != time.Hour+2*time.Minute {
		t.Fatalf("PassAhead %v", PassAhead)
	}
	now := time.UnixMilli(1767225600000)
	p := Pass{Expires: now.Add(time.Hour + 2*time.Minute).UnixMilli()}
	if !p.Current(now) {
		t.Error("a pass exactly 1 h 2 min ahead is not current")
	}
	p.Expires++
	if p.Current(now) {
		t.Error("a pass 1 ms past 1 h 2 min ahead is current")
	}
}

type pbcVectorKey struct {
	Kind         string `json:"kind"`
	CredentialID string `json:"credentialId,omitempty"`
	PublicKey    string `json:"publicKey"`
}

type pbcVector struct {
	Purpose        string       `json:"purpose"`
	Key            pbcVectorKey `json:"key"`
	CanonicalKey   string       `json:"canonicalKey"`
	Label          string       `json:"label"`
	Code           string       `json:"code"`
	Statement      string       `json:"statement"`
	StatementHash  string       `json:"statementHash"`
	Message        string       `json:"message"`
	MessageHashHex string       `json:"messageHashHex"`
	Signature      string       `json:"signature"`
}

type pbcVectors struct {
	About  string `json:"about"`
	Origin string `json:"origin"`
	Signer struct {
		Key          pbcVectorKey `json:"key"`
		CanonicalKey string       `json:"canonicalKey"`
		Code         string       `json:"code"`
	} `json:"signer"`
	Unlock  pbcVector   `json:"unlock"`
	Approve []pbcVector `json:"approve"`
	Labels  struct {
		Valid   []string `json:"valid"`
		Invalid []string `json:"invalid"`
	} `json:"labels"`
}

// pbcCode is the contract's matching code: the first 4 bytes of
// SHA-256(canonical owner key), upper-case hex, as XXXX-XXXX.
func pbcCode(canonical string) string {
	h := sha256.Sum256([]byte(canonical))
	s := strings.ToUpper(hex.EncodeToString(h[:4]))
	return s[:4] + "-" + s[4:]
}

// The shared vectors, made by an independent generator, match this code
// byte for byte, and their signatures verify for their own purpose only.
func TestPBCSharedVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "pbc-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v pbcVectors
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.DisallowUnknownFields()
	if err := d.Decode(&v); err != nil {
		t.Fatal(err)
	}
	if v.Origin != pbOrigin || len(v.Approve) != 2 || len(v.Labels.Valid) == 0 || len(v.Labels.Invalid) == 0 {
		t.Fatalf("vectors %+v", v)
	}
	signer := OwnerKey(v.Signer.Key)
	if c, err := signer.Canonical(); err != nil || string(c) != v.Signer.CanonicalKey || pbcCode(string(c)) != v.Signer.Code {
		t.Fatalf("signer %s %v", c, err)
	}
	check := func(name string, x pbcVector, statement []byte) {
		t.Helper()
		if string(statement) != x.Statement {
			t.Errorf("%s statement\n%q\nwant\n%q", name, statement, x.Statement)
		}
		c := sha256.Sum256(statement)
		if pbB64(c[:]) != x.StatementHash {
			t.Errorf("%s statement hash", name)
		}
		msg := DeviceKeyMessageV2(x.Purpose, v.Origin, c[:])
		if string(msg) != x.Message {
			t.Errorf("%s message\n%q\nwant\n%q", name, msg, x.Message)
		}
		if h := sha256.Sum256(msg); hex.EncodeToString(h[:]) != x.MessageHashHex {
			t.Errorf("%s message hash", name)
		}
		proof := OwnerProof{Kind: KindDeviceKey, PublicKey: signer.PublicKey, Signature: x.Signature}
		if !VerifyOwnerProof(x.Purpose, v.Origin, signer, proof, statement) {
			t.Errorf("%s signature refused", name)
		}
		other := PurposeUnlock
		if x.Purpose == PurposeUnlock {
			other = PurposeApprove
		}
		if VerifyOwnerProof(other, v.Origin, signer, proof, statement) {
			t.Errorf("%s signature verified as %s", name, other)
		}
	}
	// Unlock: the pass parses and rebuilds to the same bytes.
	p, err := ParsePass(v.Unlock.Statement)
	if err != nil || v.Unlock.Purpose != PurposeUnlock || p.Origin != v.Origin {
		t.Fatalf("unlock pass %v", err)
	}
	f := strings.Split(v.Unlock.Statement, "\n")
	sk, _ := unb64(f[2])
	pass, err := PassStatement(v.Origin, sk, p.Expires, p.Nonce)
	if err != nil {
		t.Fatal(err)
	}
	check("unlock", v.Unlock, []byte(pass))
	for _, x := range v.Approve {
		key := OwnerKey(x.Key)
		c, err := key.Canonical()
		if err != nil || string(c) != x.CanonicalKey || pbcCode(x.CanonicalKey) != x.Code || x.Purpose != PurposeApprove {
			t.Fatalf("approve key %s %v", c, err)
		}
		st, err := EndorseStatementV2(v.Origin, key, x.Label)
		if err != nil {
			t.Fatal(err)
		}
		check("approve "+x.Key.Kind, x, st)
	}
	if v.Approve[0].Key.Kind != KindDeviceKey || v.Approve[1].Key.Kind != KindPasskey {
		t.Fatal("the vectors cover a device key and a passkey target")
	}
	for _, l := range v.Labels.Valid {
		if !ValidLabel(l) {
			t.Errorf("valid label %q refused", l)
		}
	}
	for _, l := range v.Labels.Invalid {
		if ValidLabel(l) {
			t.Errorf("invalid label %q accepted", l)
		}
	}
	// Literal anchors, so the file cannot drift with the code unnoticed.
	if v.Unlock.MessageHashHex != "211d63709cc70678190a475e1fd76fd5020c4c6b059052686347a1f367367442" || v.Signer.Code != "1CBB-422D" || v.Approve[0].Code != "23A7-3BF2" || v.Approve[1].Code != "BC20-CCD6" {
		t.Error("the vectors file changed")
	}
}

// An endorsement carries its label through the owners frame, strictly.
func TestPBCEndorsementLabelInFrame(t *testing.T) {
	e := Endorsement{Key: DeviceKeyOwner(pbPoint(pbKey(t))), By: DeviceKeyOwner(pbPoint(pbKey(t))), Label: "lane-2", Proof: OwnerProof{Kind: "devicekey", PublicKey: "A", Signature: "B"}}
	b := Encode(Frame{Type: "owners", Owners: &Owners{Keys: []OwnerKey{}, Endorsements: []Endorsement{e}}})
	if !strings.Contains(string(b), `"label":"lane-2"`) {
		t.Fatalf("encoded %s", b)
	}
	f, err := Decode(b)
	if err != nil || f.Owners == nil || len(f.Owners.Endorsements) != 1 || f.Owners.Endorsements[0] != e {
		t.Fatalf("decoded %+v %v", f.Owners, err)
	}
	if _, err := Decode([]byte(`{"type":"owners","owners":{"keys":[],"endorsements":[{"key":{},"by":{},"label":5,"proof":{}}]}}`)); err == nil {
		t.Error("a label that is not a string decoded")
	}
}
