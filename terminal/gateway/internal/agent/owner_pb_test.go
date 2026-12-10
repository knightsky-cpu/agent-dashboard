package agent

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// PB (docs/briefs/pb-owner-pass.md): the agent pins the owner's keys and
// checks every attach and end against them. All keys are made for the test.

// testOwner is the owner's device key the fake hub's agents pin.
var testOwner = sync.OnceValue(func() *ecdsa.PrivateKey {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	return k
})

func ownerOf(k *ecdsa.PrivateKey) agentproto.OwnerKey {
	return agentproto.DeviceKeyOwner(agentproto.MarshalPublic(&k.PublicKey))
}

// deviceProof is k's owner proof of statement for origin.
func deviceProof(t *testing.T, k *ecdsa.PrivateKey, origin string, statement []byte) agentproto.OwnerProof {
	t.Helper()
	c := sha256.Sum256(statement)
	h := sha256.Sum256(agentproto.DeviceKeyMessage(origin, c[:]))
	sig, err := ecdsa.SignASN1(rand.Reader, k, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return agentproto.OwnerProof{Kind: "devicekey", PublicKey: b64(agentproto.MarshalPublic(&k.PublicKey)), Signature: b64(sig)}
}

// passkeyProof is a WebAuthn assertion by credential id over C for origin.
func passkeyProof(t *testing.T, k *ecdsa.PrivateKey, id []byte, origin, rpID string, statement []byte) agentproto.OwnerProof {
	t.Helper()
	c := sha256.Sum256(statement)
	cd, _ := json.Marshal(map[string]any{"type": "webauthn.get", "challenge": b64(c[:]), "origin": origin})
	rp := sha256.Sum256([]byte(rpID))
	ad := append(append([]byte{}, rp[:]...), 0x05, 0, 0, 0, 0)
	binary.BigEndian.PutUint32(ad[33:], 3)
	cdh := sha256.Sum256(cd)
	digest := sha256.Sum256(append(append([]byte{}, ad...), cdh[:]...))
	sig, err := ecdsa.SignASN1(rand.Reader, k, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return agentproto.OwnerProof{Kind: "passkey", CredentialID: b64(id), ClientDataJSON: b64(cd), AuthenticatorData: b64(ad), Signature: b64(sig)}
}

func endorse(t *testing.T, by *ecdsa.PrivateKey, origin string, key agentproto.OwnerKey) agentproto.Endorsement {
	t.Helper()
	st, err := agentproto.EndorseStatement(origin, key)
	if err != nil {
		t.Fatal(err)
	}
	return agentproto.Endorsement{Key: key, By: ownerOf(by), Proof: deviceProof(t, by, origin, st)}
}

// grant is what the page sends for one tab: a pass by owner, a session key's tab.
type grant struct {
	origin, machine string
	owner           *ecdsa.PrivateKey
	session         *ecdsa.PrivateKey
	expires         time.Time
	ts              time.Time
	nonce           []byte
	purpose, shell  string // the tab's; the frame's by default
}

func (g grant) apply(t *testing.T, f agentproto.Frame) agentproto.Frame {
	t.Helper()
	if g.owner == nil {
		g.owner = testOwner()
	}
	if g.session == nil {
		g.session = newKey(t)
	}
	if g.machine == "" {
		g.machine = "alpha"
	}
	now := time.Now()
	if g.expires.IsZero() {
		g.expires = now.Add(12 * time.Hour)
	}
	if g.ts.IsZero() {
		g.ts = now
	}
	if g.nonce == nil {
		g.nonce = make([]byte, 16)
		rand.Read(g.nonce)
	}
	if g.purpose == "" {
		g.purpose = f.Type
	}
	if g.shell == "" {
		g.shell = f.Name
	}
	hubNonce := make([]byte, 32)
	rand.Read(hubNonce)
	pass, err := agentproto.PassStatement(g.origin, agentproto.MarshalPublic(&g.session.PublicKey), g.expires.UnixMilli(), hubNonce)
	if err != nil {
		t.Fatal(err)
	}
	proof := deviceProof(t, g.owner, g.origin, []byte(pass))
	st, err := agentproto.TabStatement(g.origin, g.purpose, g.machine, g.shell, g.nonce, g.ts.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	f.Pass, f.Proof, f.Tab = pass, &proof, &agentproto.Tab{Nonce: b64(g.nonce), Ts: g.ts.UnixMilli(), Signature: tabSig(t, g.session, st)}
	return f
}

func tabSig(t *testing.T, k *ecdsa.PrivateKey, st []byte) string {
	t.Helper()
	h := sha256.Sum256(st)
	r, s, err := ecdsa.Sign(rand.Reader, k, h[:])
	if err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, 64)
	r.FillBytes(raw[:32])
	s.FillBytes(raw[32:])
	return b64(raw)
}

// signed is f with a fresh, valid pass, proof and tab by testOwner.
func signed(t *testing.T, origin string, f agentproto.Frame) agentproto.Frame {
	t.Helper()
	return grant{origin: origin}.apply(t, f)
}

// pinOwner sends the owners frame that pins testOwner, as the hub does after ready.
func pinOwner(t *testing.T, hc *hubConn) {
	t.Helper()
	send(t, hc, agentproto.Frame{Type: "owners", Owners: &agentproto.Owners{Keys: []agentproto.OwnerKey{ownerOf(testOwner())}, Endorsements: []agentproto.Endorsement{}}})
}

// clock is a settable time for the agent's checks.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

// stateFolder is a fresh 0700 state folder.
func stateFolder(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "state")
	if err := PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	return dir
}

const ownerOrigin = "https://hub.example.test:8443"

// ownerAgent is an agent with its own state folder and clock, for the owner checks.
func ownerAgent(t *testing.T) (*Agent, string, *clock) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "state")
	if err := PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	c := &clock{now: time.Now()}
	a, err := New(Config{Hub: ownerOrigin, Machine: "alpha", Key: newKey(t), StateDir: dir, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	return a, dir, c
}

func owners(keys []agentproto.OwnerKey, e ...agentproto.Endorsement) *agentproto.Owners {
	if keys == nil {
		keys = []agentproto.OwnerKey{}
	}
	if e == nil {
		e = []agentproto.Endorsement{}
	}
	return &agentproto.Owners{Keys: keys, Endorsements: e}
}

func pinnedFile(t *testing.T, dir string) ([]agentproto.OwnerKey, bool) {
	t.Helper()
	keys, ok, err := loadOwners(dir)
	if err != nil {
		t.Fatal("owner.json", err)
	}
	return keys, ok
}

func sameKeys(a, b []agentproto.OwnerKey) bool {
	return agentproto.Fingerprint(a) == agentproto.Fingerprint(b)
}

func TestPBPinFirstFrameOnly(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, o2 := newKey(t), newKey(t)
	a.ownersBegin()
	if a.ownerStatus() != "" {
		t.Fatal("an unpinned agent reports a status")
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	keys, ok := pinnedFile(t, dir)
	if !ok || !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o1)}) {
		t.Fatalf("first frame not pinned: %v %v", keys, ok)
	}
	info, err := os.Lstat(filepath.Join(dir, "owner.json"))
	if err != nil || info.Mode() != 0o600 {
		t.Fatalf("owner.json mode %v %v", info, err)
	}
	// A second frame, with no endorsement, adds nothing.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1), ownerOf(o2)}))
	if keys, _ := pinnedFile(t, dir); !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o1)}) {
		t.Fatal("an unendorsed key was added")
	}
	// The next connection reads the pin and reports it in the hello.
	a.ownersBegin()
	if got := a.ownerStatus(); got != agentproto.Fingerprint([]agentproto.OwnerKey{ownerOf(o1)}) {
		t.Fatalf("status %q", got)
	}
	// Pinned: a new connection's first frame does not pin as-is.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o2)}))
	if keys, _ := pinnedFile(t, dir); len(keys) != 0 {
		t.Fatalf("a pinned agent re-pinned from the hub: %v", keys)
	}
}

func TestPBPinOnlyTheFirstFrameOfAnUnpinnedConnection(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1 := newKey(t)
	a.ownersBegin()
	// A frame with a bad key is not a pin, and does not use up the first.
	a.ownersFrame(owners([]agentproto.OwnerKey{{Kind: "devicekey", PublicKey: "AA"}}))
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("a frame with a bad key was pinned")
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1), ownerOf(o1)}))
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("a frame with a duplicate key was pinned")
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	if _, ok := pinnedFile(t, dir); !ok {
		t.Fatal("the first good frame was not pinned")
	}
}

// A first frame whose pin cannot be saved uses up the connection's first
// frame: nothing is pinned until the next connection.
func TestPBFailedPinWaitsForNextConnection(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1 := newKey(t)
	a.ownersBegin()
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("pinned into a read-only folder")
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("a later frame of the same connection pinned")
	}
	if a.authorize(signedAt(t, o1, a), "attach", "lab-term-1") {
		t.Fatal("an unsaved pin was trusted")
	}
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	if _, ok := pinnedFile(t, dir); !ok {
		t.Fatal("the next connection did not pin")
	}
}

func TestPBEndorsementsOnlyFromPinnedKeys(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, o2, o3, stranger := newKey(t), newKey(t), newKey(t), newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	all := []agentproto.OwnerKey{ownerOf(o1), ownerOf(o2), ownerOf(stranger)}
	// An endorsement by a key the agent never pinned is refused, even one in the hub's list.
	a.ownersFrame(owners(all, endorse(t, stranger, ownerOrigin, ownerOf(o2))))
	if keys, _ := pinnedFile(t, dir); len(keys) != 1 {
		t.Fatalf("unknown endorser added a key: %v", keys)
	}
	// A proof over another key's statement is refused.
	wrong := endorse(t, o1, ownerOrigin, ownerOf(o3))
	wrong.Key = ownerOf(o2)
	a.ownersFrame(owners(all, wrong))
	if keys, _ := pinnedFile(t, dir); len(keys) != 1 {
		t.Fatal("a proof for another key added one")
	}
	// A proof for another origin is refused.
	a.ownersFrame(owners(all, endorse(t, o1, "https://other.example.test", ownerOf(o2))))
	if keys, _ := pinnedFile(t, dir); len(keys) != 1 {
		t.Fatal("a proof for another origin added a key")
	}
	// A key not in the hub's list is never added, endorsed or not.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}, endorse(t, o1, ownerOrigin, ownerOf(o2))))
	if keys, _ := pinnedFile(t, dir); len(keys) != 1 {
		t.Fatal("a key the hub does not list was added")
	}
	// A pinned key's endorsement adds, and a chain within one frame adds both.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1), ownerOf(o2), ownerOf(o3)},
		endorse(t, o2, ownerOrigin, ownerOf(o3)), endorse(t, o1, ownerOrigin, ownerOf(o2))))
	if keys, _ := pinnedFile(t, dir); !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o1), ownerOf(o2), ownerOf(o3)}) {
		t.Fatalf("endorsed chain not added: %v", keys)
	}
}

func TestPBPasskeyEndorsement(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, p := newKey(t), newKey(t)
	id := make([]byte, 20)
	rand.Read(id)
	pk := agentproto.PasskeyOwner(id, agentproto.MarshalPublic(&p.PublicKey))
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{pk}))
	st, _ := agentproto.EndorseStatement(ownerOrigin, ownerOf(o1))
	e := agentproto.Endorsement{Key: ownerOf(o1), By: pk, Proof: passkeyProof(t, p, id, ownerOrigin, "hub.example.test", st)}
	a.ownersFrame(owners([]agentproto.OwnerKey{pk, ownerOf(o1)}, e))
	if keys, _ := pinnedFile(t, dir); len(keys) != 2 {
		t.Fatalf("a passkey's endorsement was refused: %v", keys)
	}
}

func TestPBRemovalAndEmptyNeverRepins(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, o2 := newKey(t), newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1), ownerOf(o2)}))
	// A pinned key missing from the hub's frame is removed.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o2)}))
	if keys, _ := pinnedFile(t, dir); !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o2)}) {
		t.Fatalf("removal: %v", keys)
	}
	// A removed key's endorser can no longer endorse: o1 is gone.
	o3 := newKey(t)
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o2), ownerOf(o3)}, endorse(t, o1, ownerOrigin, ownerOf(o3))))
	if keys, _ := pinnedFile(t, dir); len(keys) != 1 {
		t.Fatal("a removed key endorsed a new one")
	}
	// Nor can a pinned key the hub no longer lists, in the frame that drops it.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o3)}, endorse(t, o2, ownerOrigin, ownerOf(o3))))
	if keys, ok := pinnedFile(t, dir); !ok || len(keys) != 0 {
		t.Fatalf("a dropped key endorsed a new one: %v", keys)
	}
	// An empty pinned set never pins again, on this connection or the next.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o3)}))
	a.ownersBegin()
	if a.ownerStatus() != agentproto.Fingerprint(nil) {
		t.Fatalf("empty status %q", a.ownerStatus())
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o3)}))
	if keys, ok := pinnedFile(t, dir); !ok || len(keys) != 0 {
		t.Fatalf("an empty set re-pinned: %v", keys)
	}
}

func TestPBRepin(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, o2 := newKey(t), newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	if err := Repin(dir); err != nil {
		t.Fatal(err)
	}
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("repin left owner.json")
	}
	// During the same connection nothing is trusted and nothing is written back.
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1), ownerOf(o2)}, endorse(t, o1, ownerOrigin, ownerOf(o2))))
	if _, ok := pinnedFile(t, dir); ok {
		t.Fatal("owner.json came back before the next connection")
	}
	if a.authorize(signedAt(t, o1, a), "attach", "lab-term-1") {
		t.Fatal("a repinned agent trusted its old keys on the same connection")
	}
	// The next connection pins again.
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o2)}))
	if keys, _ := pinnedFile(t, dir); !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o2)}) {
		t.Fatalf("repin did not pin again: %v", keys)
	}
	// Repin with nothing pinned is fine; a missing or bad folder is not.
	if err := Repin(dir); err != nil {
		t.Fatal(err)
	}
	if err := Repin(dir); err != nil {
		t.Fatal("repin twice", err)
	}
	if err := Repin(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("repin of a missing folder succeeded")
	}
	if err := Repin("relative"); err == nil {
		t.Fatal("repin of a relative folder succeeded")
	}
}

func TestPBOwnerFileStrict(t *testing.T) {
	o1 := newKey(t)
	good, _ := json.Marshal(map[string]any{"version": 1, "keys": []agentproto.OwnerKey{ownerOf(o1)}})
	k, _ := agentproto.DeviceKeyOwner(agentproto.MarshalPublic(&o1.PublicKey)).Canonical()
	bad := map[string]string{
		"unknown field": `{"version":1,"keys":[],"x":1}`,
		"version":       `{"version":2,"keys":[]}`,
		"no keys":       `{"version":1}`,
		"null keys":     `{"version":1,"keys":null}`,
		"trailing":      `{"version":1,"keys":[]} {}`,
		"bad key":       `{"version":1,"keys":[{"kind":"devicekey","publicKey":"AA"}]}`,
		"key field":     `{"version":1,"keys":[{"kind":"devicekey","publicKey":"x","y":1}]}`,
		"duplicate":     `{"version":1,"keys":[` + string(k) + `,` + string(k) + `]}`,
		"empty":         ``,
		"wrong type":    `{"version":1,"keys":{}}`,
	}
	for name, body := range bad {
		a, dir, _ := ownerAgent(t)
		if err := os.WriteFile(filepath.Join(dir, "owner.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, _, err := loadOwners(dir); err == nil {
			t.Errorf("%s: loaded", name)
		}
		// A damaged file denies everything and is never replaced from the hub.
		a.ownersBegin()
		a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
		if b, _ := os.ReadFile(filepath.Join(dir, "owner.json")); string(b) != body {
			t.Errorf("%s: damaged owner.json was rewritten", name)
		}
		if a.authorize(signedAt(t, o1, a), "attach", "lab-term-1") {
			t.Errorf("%s: a damaged owner.json trusted a key", name)
		}
	}
	_, dir, _ := ownerAgent(t)
	path := filepath.Join(dir, "owner.json")
	if err := os.WriteFile(path, good, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadOwners(dir); err == nil {
		t.Error("a 0644 owner.json loaded")
	}
	os.Remove(path)
	target := filepath.Join(dir, "elsewhere.json")
	os.WriteFile(target, good, 0o600)
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadOwners(dir); err == nil {
		t.Error("a symlinked owner.json was followed")
	}
	os.Remove(path)
	if err := os.WriteFile(path, good, 0o600); err != nil {
		t.Fatal(err)
	}
	if keys, ok, err := loadOwners(dir); err != nil || !ok || !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o1)}) {
		t.Fatalf("good owner.json: %v %v %v", keys, ok, err)
	}
}

// The pin is written atomically and never through a symlink in its place.
func TestPBOwnerFileWriteReplacesSymlink(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	outside := filepath.Join(t.TempDir(), "outside.json")
	if err := os.WriteFile(outside, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	a.ownersBegin()
	// A symlink placed after the session read "no pin" is replaced, not written through.
	if err := os.Symlink(outside, filepath.Join(dir, "owner.json")); err != nil {
		t.Fatal(err)
	}
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(newKey(t))}))
	if b, _ := os.ReadFile(outside); string(b) != "keep" {
		t.Fatal("the pin was written through a symlink")
	}
	info, err := os.Lstat(filepath.Join(dir, "owner.json"))
	if err != nil || info.Mode() != 0o600 {
		t.Fatalf("owner.json after replacing a symlink: %v %v", info, err)
	}
}

// signedAt is an attach for lab-term-1 by owner at the agent's clock.
func signedAt(t *testing.T, owner *ecdsa.PrivateKey, a *Agent) agentproto.Frame {
	t.Helper()
	now := a.now()
	return grant{origin: ownerOrigin, owner: owner, expires: now.Add(time.Hour), ts: now}.apply(t, agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1"})
}

func pinned(t *testing.T, keys ...*ecdsa.PrivateKey) (*Agent, *clock) {
	t.Helper()
	a, _, c := ownerAgent(t)
	var list []agentproto.OwnerKey
	for _, k := range keys {
		list = append(list, ownerOf(k))
	}
	a.ownersBegin()
	a.ownersFrame(owners(list))
	return a, c
}

func TestPBAuthorize(t *testing.T) {
	owner := newKey(t)
	a, c := pinned(t, owner)
	now := c.Now()
	attach := agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1"}
	ok := func(g grant, f agentproto.Frame, purpose, shell string) bool {
		t.Helper()
		if g.origin == "" {
			g.origin = ownerOrigin
		}
		if g.owner == nil {
			g.owner = owner
		}
		if g.expires.IsZero() {
			g.expires = now.Add(time.Hour)
		}
		if g.ts.IsZero() {
			g.ts = now
		}
		return a.authorize(g.apply(t, f), purpose, shell)
	}
	if !ok(grant{}, attach, "attach", "lab-term-1") {
		t.Fatal("a good attach is refused")
	}
	end := agentproto.Frame{Type: "end", ID: "2", Name: "lab-term-2"}
	if !ok(grant{}, end, "end", "lab-term-2") {
		t.Fatal("a good end is refused")
	}
	// The proof must be by a pinned key.
	if ok(grant{owner: newKey(t)}, attach, "attach", "lab-term-1") {
		t.Error("an unpinned owner key was accepted")
	}
	// The pass's origin is the enrolled origin.
	if ok(grant{origin: "https://other.example.test:8443"}, attach, "attach", "lab-term-1") {
		t.Error("a pass for another origin was accepted")
	}
	// Even with the owner's proof of it made for the enrolled origin.
	{
		session := newKey(t)
		hubNonce := make([]byte, 32)
		rand.Read(hubNonce)
		other := "https://other.example.test:8443"
		pass, _ := agentproto.PassStatement(other, agentproto.MarshalPublic(&session.PublicKey), now.Add(time.Hour).UnixMilli(), hubNonce)
		proof := deviceProof(t, owner, ownerOrigin, []byte(pass))
		nonce := make([]byte, 16)
		rand.Read(nonce)
		st, _ := agentproto.TabStatement(other, "attach", "alpha", "lab-term-1", nonce, now.UnixMilli())
		f := attach
		f.Pass, f.Proof, f.Tab = pass, &proof, &agentproto.Tab{Nonce: b64(nonce), Ts: now.UnixMilli(), Signature: tabSig(t, session, st)}
		if a.authorize(f, "attach", "lab-term-1") {
			t.Error("a pass naming another origin was accepted")
		}
	}
	// The expiry is in the future, and at most 12 h 2 min ahead.
	if ok(grant{expires: now}, attach, "attach", "lab-term-1") {
		t.Error("a pass expiring now was accepted")
	}
	if !ok(grant{expires: now.Add(time.Millisecond)}, attach, "attach", "lab-term-1") {
		t.Error("a pass 1 ms ahead was refused")
	}
	if !ok(grant{expires: now.Add(12*time.Hour + 2*time.Minute)}, attach, "attach", "lab-term-1") {
		t.Error("a pass 12 h 2 min ahead was refused")
	}
	if ok(grant{expires: now.Add(12*time.Hour + 2*time.Minute + time.Millisecond)}, attach, "attach", "lab-term-1") {
		t.Error("a pass past 12 h 2 min was accepted")
	}
	// The tab's purpose, machine and shell are the frame's.
	if ok(grant{purpose: "end"}, attach, "attach", "lab-term-1") {
		t.Error("an end tab opened an attach")
	}
	if ok(grant{machine: "bravo"}, attach, "attach", "lab-term-1") {
		t.Error("a tab for another machine was accepted")
	}
	if ok(grant{shell: "lab-term-9"}, attach, "attach", "lab-term-1") {
		t.Error("a tab for another shell was accepted")
	}
	// |now - ts| <= 120 s, both ways.
	for _, d := range []time.Duration{-120 * time.Second, 120 * time.Second} {
		if !ok(grant{ts: now.Add(d)}, attach, "attach", "lab-term-1") {
			t.Errorf("a tab %v away was refused", d)
		}
	}
	for _, d := range []time.Duration{-120*time.Second - time.Millisecond, 120*time.Second + time.Millisecond} {
		if ok(grant{ts: now.Add(d)}, attach, "attach", "lab-term-1") {
			t.Errorf("a tab %v away was accepted", d)
		}
	}
	// The tab is the pass's session key's.
	f := grant{origin: ownerOrigin, owner: owner, expires: now.Add(time.Hour), ts: now}.apply(t, attach)
	other := grant{origin: ownerOrigin, owner: owner, expires: now.Add(time.Hour), ts: now}.apply(t, attach)
	f.Tab = other.Tab
	if a.authorize(f, "attach", "lab-term-1") {
		t.Error("a tab by another session key was accepted")
	}
	// A proof of another pass does not carry this one.
	f = grant{origin: ownerOrigin, owner: owner, expires: now.Add(time.Hour), ts: now}.apply(t, attach)
	f.Proof = other.Proof
	if a.authorize(f, "attach", "lab-term-1") {
		t.Error("a proof of another pass was accepted")
	}
	// Missing parts.
	f = grant{origin: ownerOrigin, owner: owner, expires: now.Add(time.Hour), ts: now}.apply(t, attach)
	for name, g := range map[string]func(*agentproto.Frame){
		"pass":  func(f *agentproto.Frame) { f.Pass = "" },
		"proof": func(f *agentproto.Frame) { f.Proof = nil },
		"tab":   func(f *agentproto.Frame) { f.Tab = nil },
	} {
		h := f
		g(&h)
		if a.authorize(h, "attach", "lab-term-1") {
			t.Errorf("no %s: accepted", name)
		}
	}
	if !a.authorize(f, "attach", "lab-term-1") {
		t.Fatal("the full frame is refused")
	}
	// The same tab nonce twice: refused, though everything else is fresh.
	if a.authorize(f, "attach", "lab-term-1") {
		t.Error("a replayed tab was accepted")
	}
}

// A refused tab does not use up its nonce: only accepted tabs are remembered.
func TestPBNonceOnlyAfterChecks(t *testing.T) {
	owner := newKey(t)
	a, c := pinned(t, owner)
	nonce := make([]byte, 16)
	rand.Read(nonce)
	now := c.Now()
	bad := grant{origin: ownerOrigin, owner: newKey(t), expires: now.Add(time.Hour), ts: now, nonce: nonce}.apply(t, agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1"})
	if a.authorize(bad, "attach", "lab-term-1") {
		t.Fatal("an unpinned key was accepted")
	}
	good := grant{origin: ownerOrigin, owner: owner, expires: now.Add(time.Hour), ts: now, nonce: nonce}.apply(t, agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1"})
	if !a.authorize(good, "attach", "lab-term-1") {
		t.Fatal("a refused tab used up its nonce")
	}
}

func TestPBNonceCacheFullRefuses(t *testing.T) {
	owner := newKey(t)
	a, c := pinned(t, owner)
	now := c.Now()
	// Fill the cache to its bound with unexpired nonces.
	a.nonceMu.Lock()
	for i := range 4096 { // the brief's bound

		var n [16]byte
		binary.BigEndian.PutUint64(n[:], uint64(i)+1)
		a.nonces[string(n[:])] = now
	}
	a.nonceMu.Unlock()
	frame := func() agentproto.Frame {
		return grant{origin: ownerOrigin, owner: owner, expires: c.Now().Add(time.Hour), ts: c.Now()}.apply(t, agentproto.Frame{Type: "attach", ID: "1", Name: "lab-term-1"})
	}
	if a.authorize(frame(), "attach", "lab-term-1") {
		t.Fatal("a full cache evicted an unexpired nonce")
	}
	a.nonceMu.Lock()
	n := len(a.nonces)
	a.nonceMu.Unlock()
	if n != 4096 {
		t.Fatalf("cache size %d", n)
	}
	// One nonce short of five minutes old: still full.
	c.add(5*time.Minute - time.Millisecond)
	if a.authorize(frame(), "attach", "lab-term-1") {
		t.Fatal("a nonce younger than 5 minutes was evicted")
	}
	// Five minutes on, the old nonces are forgotten and there is room.
	c.add(time.Millisecond)
	if !a.authorize(frame(), "attach", "lab-term-1") {
		t.Fatal("expired nonces were not swept")
	}
}

// A nonce is refused again for 5 minutes, even with a new pass around it.
func TestPBNonceReplayWindow(t *testing.T) {
	owner := newKey(t)
	a, c := pinned(t, owner)
	nonce := make([]byte, 16)
	rand.Read(nonce)
	at := func() agentproto.Frame {
		return grant{origin: ownerOrigin, owner: owner, expires: c.Now().Add(time.Hour), ts: c.Now(), nonce: nonce}.apply(t, agentproto.Frame{Type: "end", ID: "1", Name: "lab-term-1"})
	}
	if !a.authorize(at(), "end", "lab-term-1") {
		t.Fatal("first use refused")
	}
	c.add(5*time.Minute - time.Millisecond)
	if a.authorize(at(), "end", "lab-term-1") {
		t.Fatal("a nonce was reused within 5 minutes")
	}
	c.add(time.Millisecond)
	if !a.authorize(at(), "end", "lab-term-1") {
		t.Fatal("a nonce was still refused after 5 minutes")
	}
}

// The tab's machine is this agent's own name, whatever it is.
func TestPBTabMachineIsThisAgent(t *testing.T) {
	owner := newKey(t)
	dir := stateFolder(t)
	c := &clock{now: time.Now()}
	a, err := New(Config{Hub: ownerOrigin, Machine: "delta", Key: newKey(t), StateDir: dir, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(owner)}))
	f := agentproto.Frame{Type: "end", ID: "1", Name: "lab-term-1"}
	if !a.authorize(grant{origin: ownerOrigin, owner: owner, machine: "delta", expires: c.Now().Add(time.Hour), ts: c.Now()}.apply(t, f), "end", "lab-term-1") {
		t.Fatal("delta refused its own tab")
	}
	if a.authorize(grant{origin: ownerOrigin, owner: owner, machine: "alpha", expires: c.Now().Add(time.Hour), ts: c.Now()}.apply(t, f), "end", "lab-term-1") {
		t.Fatal("delta accepted alpha's tab")
	}
}

func TestPBAuthorizeUnpinnedDenies(t *testing.T) {
	a, _, _ := ownerAgent(t)
	a.ownersBegin()
	if a.authorize(signedAt(t, testOwner(), a), "attach", "lab-term-1") {
		t.Fatal("an unpinned agent accepted an attach")
	}
}

func TestPBRunNeedsStateDir(t *testing.T) {
	a, err := New(Config{Hub: ownerOrigin, Machine: "alpha", Key: newKey(t), Shells: newShells(t, &fakeTmux{})})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Run(t.Context()); err == nil || !strings.Contains(err.Error(), "state") {
		t.Fatalf("Run without a state folder: %v", err)
	}
}
