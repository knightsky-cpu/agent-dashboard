package agentproto

// Phase B (docs/briefs/pb-owner-pass.md): the owner's keys, the owner proofs,
// and the three statements (pass, endorse, tab). The hub and the agent build
// and check every one of them here and nowhere else. PBc
// (docs/briefs/pbc-purpose-signing.md) tags each device-key proof with its
// purpose, adds the label to the endorse statement, and keeps endorsements
// to the Lab Ops app's device keys.

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

const (
	passVersion      = "lab-term-pass-v1"
	endorseVersion   = "lab-term-endorse-v2"
	tabVersion       = "lab-term-tab-v1"
	deviceKeyVersion = "lab-term-devicekey-v2"
	// PassAhead is the furthest a pass may expire after now: 1 h 2 min (the
	// page mints 1-hour passes).
	PassAhead = time.Hour + 2*time.Minute
	// The purposes a version 2 device-key message names: a pass (unlock)
	// or an endorse statement (approve).
	PurposeUnlock  = "unlock"
	PurposeApprove = "approve"
	// TabWindow is the most a tab's time may differ from the agent's clock.
	TabWindow = 120 * time.Second
	// The kinds of owner key and owner proof.
	KindDeviceKey = "devicekey"
	KindPasskey   = "passkey"
)

// OwnerKey is one of the owner's keys. Its fields are declared in the
// protocol's canonical order, so json.Marshal gives the canonical form.
type OwnerKey struct {
	Kind         string `json:"kind"`
	CredentialID string `json:"credentialId,omitempty"`
	PublicKey    string `json:"publicKey"`
}

// OwnerProof proves a statement with an owner key: a device-key signature or
// a WebAuthn assertion.
type OwnerProof struct {
	Kind              string `json:"kind"`
	PublicKey         string `json:"publicKey,omitempty"`
	CredentialID      string `json:"credentialId,omitempty"`
	ClientDataJSON    string `json:"clientDataJSON,omitempty"`
	AuthenticatorData string `json:"authenticatorData,omitempty"`
	Signature         string `json:"signature,omitempty"`
}

// Tab is a session key's signature over one tab statement.
type Tab struct {
	Nonce     string `json:"nonce"`
	Ts        int64  `json:"ts"`
	Signature string `json:"signature"`
}

// Endorsement: By's proof of the version 2 endorse statement for Key and
// Label, the endorsed device's label when it was approved.
type Endorsement struct {
	Key   OwnerKey   `json:"key"`
	By    OwnerKey   `json:"by"`
	Label string     `json:"label"`
	Proof OwnerProof `json:"proof"`
}

// Owners is the hub's owners frame: its live devices' keys and endorsements.
type Owners struct {
	Keys         []OwnerKey    `json:"keys"`
	Endorsements []Endorsement `json:"endorsements"`
}

// Pass is a parsed pass statement.
type Pass struct {
	Origin     string
	SessionKey *ecdsa.PublicKey
	Expires    int64 // unix ms
	Nonce      []byte
}

// unb64 accepts only canonical unpadded base64url, never empty.
func unb64(s string) ([]byte, bool) {
	b, err := decodeB64(s)
	return b, err == nil
}

func decodeB64(s string) ([]byte, error) {
	b, err := b64.Strict().DecodeString(s)
	if err != nil || s == "" || b64.EncodeToString(b) != s {
		return nil, errors.New("agentproto: base64url")
	}
	return b, nil
}

// validOrigin: https://host[:port], with no path and no spaces, as Message.
func validOrigin(origin string) bool {
	return strings.HasPrefix(origin, "https://") && len(origin) > len("https://") && !strings.ContainsAny(origin[len("https://"):], " \t\r\n/")
}

// decimal is the canonical decimal form: digits only, no leading zero.
var decimal = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

func DeviceKeyOwner(pub []byte) OwnerKey {
	return OwnerKey{Kind: KindDeviceKey, PublicKey: b64.EncodeToString(pub)}
}

func PasskeyOwner(id, pub []byte) OwnerKey {
	return OwnerKey{Kind: KindPasskey, CredentialID: b64.EncodeToString(id), PublicKey: b64.EncodeToString(pub)}
}

// Public is the key's P-256 point, after the key's own checks.
func (k OwnerKey) Public() (*ecdsa.PublicKey, error) {
	if _, err := k.Canonical(); err != nil {
		return nil, err
	}
	raw, _ := unb64(k.PublicKey)
	return PublicKey(raw)
}

// Canonical checks the key and returns its canonical JSON: the protocol's
// key order and no spaces. A passkey's credential id is 16 to 1023 bytes,
// the registration verifier's bounds.
func (k OwnerKey) Canonical() ([]byte, error) {
	bad := errors.New("agentproto: owner key")
	raw, ok := unb64(k.PublicKey)
	if !ok {
		return nil, bad
	}
	if _, err := PublicKey(raw); err != nil {
		return nil, bad
	}
	switch k.Kind {
	case KindDeviceKey:
		if k.CredentialID != "" {
			return nil, bad
		}
	case KindPasskey:
		id, ok := unb64(k.CredentialID)
		if !ok || len(id) < 16 || len(id) > 1023 {
			return nil, bad
		}
	default:
		return nil, bad
	}
	return json.Marshal(k)
}

// DeviceKeyMessageV2 is the message the Lab Ops app signs for purpose over
// C, the SHA-256 of the statement it parsed itself:
// lab-term-devicekey-v2\n<purpose>\n<origin>\n<b64url C>.
func DeviceKeyMessageV2(purpose, origin string, c []byte) []byte {
	return []byte(deviceKeyVersion + "\n" + purpose + "\n" + origin + "\n" + b64.EncodeToString(c))
}

// ValidLabel is the hub's device label rule: 1 to 40 of A-Z, a-z, 0-9,
// space, '.', '_' and '-'.
func ValidLabel(label string) bool {
	if len(label) < 1 || len(label) > 40 {
		return false
	}
	for _, ch := range label {
		if !(ch >= 'A' && ch <= 'Z' || ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == ' ' || ch == '.' || ch == '_' || ch == '-') {
			return false
		}
	}
	return true
}

// PassStatement: lab-term-pass-v1\n<origin>\n<b64url session key>\n<expires ms>\n<b64url nonce>.
func PassStatement(origin string, sessionKey []byte, expires int64, nonce []byte) (string, error) {
	s := passVersion + "\n" + origin + "\n" + b64.EncodeToString(sessionKey) + "\n" + strconv.FormatInt(expires, 10) + "\n" + b64.EncodeToString(nonce)
	if _, err := ParsePass(s); err != nil {
		return "", err
	}
	return s, nil
}

// ParsePass reads a pass statement strictly: five lines, an https origin, a
// valid P-256 session key, a canonical positive expiry and a 32-byte nonce
// (the hub's challenges are 32 bytes).
func ParsePass(s string) (Pass, error) {
	bad := errors.New("agentproto: pass")
	f := strings.Split(s, "\n")
	if len(s) > 1024 || len(f) != 5 || f[0] != passVersion || !validOrigin(f[1]) || !decimal.MatchString(f[3]) {
		return Pass{}, bad
	}
	raw, ok := unb64(f[2])
	if !ok {
		return Pass{}, bad
	}
	key, err := PublicKey(raw)
	if err != nil {
		return Pass{}, bad
	}
	expires, err := strconv.ParseInt(f[3], 10, 64)
	if err != nil {
		return Pass{}, bad
	}
	nonce, ok := unb64(f[4])
	if !ok || len(nonce) != 32 {
		return Pass{}, bad
	}
	return Pass{Origin: f[1], SessionKey: key, Expires: expires, Nonce: nonce}, nil
}

// Current: the pass expires after now, and at most PassAhead after it.
func (p Pass) Current(now time.Time) bool {
	ms := now.UnixMilli()
	return p.Expires > ms && p.Expires <= now.Add(PassAhead).UnixMilli()
}

// EndorseStatementV2: lab-term-endorse-v2\n<origin>\n<canonical key JSON>\n<label>.
func EndorseStatementV2(origin string, key OwnerKey, label string) ([]byte, error) {
	if !validOrigin(origin) || !ValidLabel(label) {
		return nil, errors.New("agentproto: endorse")
	}
	c, err := key.Canonical()
	if err != nil {
		return nil, err
	}
	return []byte(endorseVersion + "\n" + origin + "\n" + string(c) + "\n" + label), nil
}

// TabStatement: lab-term-tab-v1\n<origin>\n<attach|end>\n<machine>\n<shell>\n<b64url 16-byte nonce>\n<unix ms>.
func TabStatement(origin, purpose, machine, shell string, nonce []byte, ts int64) ([]byte, error) {
	if !validOrigin(origin) || (purpose != "attach" && purpose != "end") || !ValidMachine(machine) || !shells.Valid(shell) || len(nonce) != 16 {
		return nil, errors.New("agentproto: tab")
	}
	return []byte(tabVersion + "\n" + origin + "\n" + purpose + "\n" + machine + "\n" + shell + "\n" + b64.EncodeToString(nonce) + "\n" + strconv.FormatInt(ts, 10)), nil
}

// VerifyTab checks the tab's raw r||s signature, by the pass's session key,
// over the tab statement for the pass's origin and this purpose, machine and
// shell. The caller checks the time window and the nonce's reuse.
func VerifyTab(p Pass, purpose, machine, shell string, t Tab) bool {
	nonce, ok := unb64(t.Nonce)
	sig, ok2 := unb64(t.Signature)
	if !ok || !ok2 || len(sig) != 64 || p.SessionKey == nil {
		return false
	}
	st, err := TabStatement(p.Origin, purpose, machine, shell, nonce, t.Ts)
	if err != nil {
		return false
	}
	h := sha256.Sum256(st)
	return ecdsa.Verify(p.SessionKey, h[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

// Names reports whether the proof says it is by key k: the same device key,
// or the same passkey credential.
func (p OwnerProof) Names(k OwnerKey) bool {
	switch p.Kind {
	case KindDeviceKey:
		return k.Kind == KindDeviceKey && p.PublicKey == k.PublicKey
	case KindPasskey:
		return k.Kind == KindPasskey && p.CredentialID == k.CredentialID
	}
	return false
}

// VerifyOwnerProof checks proof as key's proof, for purpose, of statement
// for origin, over C = SHA-256(statement). For PurposeUnlock (statement is a
// pass): a device key's DER signature over DeviceKeyMessageV2("unlock"), or
// a WebAuthn assertion with challenge C under webauthn's rules (type
// webauthn.get, the origin, the RP ID hash of its host, UP and UV), with no
// sign-counter check. For PurposeApprove (statement is an endorse
// statement): only a device key's DER signature over
// DeviceKeyMessageV2("approve"); a passkey never approves. Any other purpose
// verifies nothing.
func VerifyOwnerProof(purpose, origin string, key OwnerKey, proof OwnerProof, statement []byte) bool {
	if purpose != PurposeUnlock && purpose != PurposeApprove {
		return false
	}
	pub, err := key.Public()
	if err != nil || !validOrigin(origin) || !proof.Names(key) {
		return false
	}
	sig, ok := unb64(proof.Signature)
	if !ok {
		return false
	}
	c := sha256.Sum256(statement)
	if key.Kind == KindDeviceKey {
		if proof.CredentialID != "" || proof.ClientDataJSON != "" || proof.AuthenticatorData != "" {
			return false
		}
		h := sha256.Sum256(DeviceKeyMessageV2(purpose, origin, c[:]))
		return ecdsa.VerifyASN1(pub, h[:], sig)
	}
	if purpose != PurposeUnlock || proof.PublicKey != "" {
		return false
	}
	id, _ := unb64(key.CredentialID)
	cd, ok := unb64(proof.ClientDataJSON)
	ad, ok2 := unb64(proof.AuthenticatorData)
	u, err := url.Parse(origin)
	if !ok || !ok2 || err != nil {
		return false
	}
	v, err := webauthn.NewVerifier(webauthn.Config{RPID: u.Hostname(), Origin: origin})
	if err != nil {
		return false
	}
	_, err = v.VerifyAssertion(c[:], webauthn.Credential{ID: id, PublicKey: pub}, id, cd, ad, sig)
	return err == nil
}

// Fingerprint names a pinned set: "<n>:<8 hex>", the first 4 bytes of
// SHA-256 over the sorted canonical keys joined by newlines.
func Fingerprint(keys []OwnerKey) string {
	lines := make([]string, 0, len(keys))
	for _, k := range keys {
		c, _ := json.Marshal(k)
		lines = append(lines, string(c))
	}
	sort.Strings(lines)
	h := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return strconv.Itoa(len(keys)) + ":" + hex.EncodeToString(h[:4])
}

var ownerStatus = regexp.MustCompile(`^(0|[1-9][0-9]{0,3}):[0-9a-f]{8}$`)

// ValidOwnerStatus: a hello's owner field, as Fingerprint makes it.
func ValidOwnerStatus(s string) bool { return ownerStatus.MatchString(s) }
