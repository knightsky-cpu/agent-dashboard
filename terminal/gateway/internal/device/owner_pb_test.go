package device

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// PB items 1 and 4 (docs/briefs/pb-owner-pass.md): every unlock may carry a
// pass, which binds the ceremony's signed challenge to SHA-256(pass); the
// hub stores endorsements beside the device, in devices.json version 2.

func pbPub(k *ecdsa.PrivateKey) []byte { return elliptic.Marshal(k.Curve, k.X, k.Y) }

// pbPass is a pass for origin around the issued challenge ch.
func pbPass(t testing.TB, o string, expires time.Time, ch []byte) (string, []byte) {
	t.Helper()
	s, err := agentproto.PassStatement(o, pbPub(key(200)), expires.UnixMilli(), ch)
	if err != nil {
		t.Fatal(err)
	}
	c := sha256.Sum256([]byte(s))
	return s, c[:]
}

func pbNow(f *fixture) time.Time { return f.clock.Now() }

// pbKeyDevice enrolls a device (passkey seed) with a device key (keySeed), stepped up.
func pbKeyDevice(t *testing.T, f *fixture, seed, keySeed byte) (Device, session.Session) {
	t.Helper()
	d, s := enroll(t, f, seed)
	s = step(t, f, s, seed, 1)
	addKey(t, f, s.ID, keySeed)
	return d, s
}

func TestPBSignInWithKeyAndPass(t *testing.T) {
	f := setup(t)
	pbKeyDevice(t, f, 1, 8)
	k := key(8)
	try := func(pass func(ch []byte) (string, []byte)) error {
		t.Helper()
		ch, e := f.r.SignInChallenge(DeviceKey)
		if e != nil {
			t.Fatal(e)
		}
		p, signed := pass(ch)
		// PBc: with a pass, the version 2 unlock message; without, v1 assert.
		m := keyMessage("assert", signed)
		if p != "" {
			m = unlockMessage(signed)
		}
		_, _, e = f.r.SignInWithKeyPassFrom("", p, ch, pbPub(k), sign(k, m))
		return e
	}
	now := pbNow(f)
	good := func(ch []byte) (string, []byte) { return pbPass(t, origin, now.Add(time.Hour), ch) }
	if e := try(good); e != nil {
		t.Fatal("a good pass sign-in:", e)
	}
	// Without a pass the signed challenge is the issued one, as today.
	if e := try(func(ch []byte) (string, []byte) { return "", ch }); e != nil {
		t.Fatal("no pass:", e)
	}
	cases := map[string]func(ch []byte) (string, []byte){
		// With a pass the proof must be over SHA-256(pass), not the challenge.
		"signed the challenge": func(ch []byte) (string, []byte) { p, _ := pbPass(t, origin, now.Add(time.Hour), ch); return p, ch },
		"nonce not issued": func(ch []byte) (string, []byte) {
			other := bytes.Clone(ch)
			other[0] ^= 1
			return pbPass(t, origin, now.Add(time.Hour), other)
		},
		"another origin": func(ch []byte) (string, []byte) {
			return pbPass(t, "https://other.invalid:8843", now.Add(time.Hour), ch)
		},
		"expires now": func(ch []byte) (string, []byte) { return pbPass(t, origin, now, ch) },
		"past 1h2m": func(ch []byte) (string, []byte) {
			return pbPass(t, origin, now.Add(time.Hour+2*time.Minute+time.Millisecond), ch)
		},
		"malformed": func(ch []byte) (string, []byte) {
			p, c := pbPass(t, origin, now.Add(time.Hour), ch)
			return p + "\n", c
		},
		"bad session key": func(ch []byte) (string, []byte) {
			p, _ := pbPass(t, origin, now.Add(time.Hour), ch)
			parts := strings.Split(p, "\n")
			parts[2] = base64.RawURLEncoding.EncodeToString(make([]byte, 65))
			p = strings.Join(parts, "\n")
			c := sha256.Sum256([]byte(p))
			return p, c[:]
		},
	}
	for name, c := range cases {
		if e := try(c); e == nil {
			t.Errorf("%s: signed in", name)
		}
	}
	if e := try(func(ch []byte) (string, []byte) { return pbPass(t, origin, now.Add(time.Hour+2*time.Minute), ch) }); e != nil {
		t.Error("a pass exactly 1 h 2 min ahead:", e)
	}
	if e := try(func(ch []byte) (string, []byte) { return pbPass(t, origin, now.Add(time.Millisecond), ch) }); e != nil {
		t.Error("a pass 1 ms ahead:", e)
	}
	// The issued challenge is burned by a refused pass, and is single-use.
	ch, _ := f.r.SignInChallenge(DeviceKey)
	bad, _ := pbPass(t, "https://other.invalid:8843", now.Add(time.Hour), ch)
	p, signed := pbPass(t, origin, now.Add(time.Hour), ch)
	if _, _, e := f.r.SignInWithKeyPassFrom("", bad, ch, pbPub(k), sign(k, unlockMessage(signed))); e == nil {
		t.Fatal("bad origin accepted")
	}
	if _, _, e := f.r.SignInWithKeyPassFrom("", p, ch, pbPub(k), sign(k, unlockMessage(signed))); e == nil {
		t.Fatal("a challenge refused once was used again")
	}
}

func TestPBSignInWithPasskeyAndPass(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	step(t, f, s, 1, 1)
	now := pbNow(f)
	ch, _ := f.r.SignInChallenge(Assert)
	p, c := pbPass(t, origin, now.Add(time.Hour), ch)
	id, cd, ad, sig := assertion(1, c, 2)
	if _, _, e := f.r.SignInWithPasskeyPassFrom("", p, ch, id, cd, ad, sig); e != nil {
		t.Fatal("passkey with pass:", e)
	}
	// An assertion over the issued challenge does not carry a pass.
	ch, _ = f.r.SignInChallenge(Assert)
	p, _ = pbPass(t, origin, now.Add(time.Hour), ch)
	id, cd, ad, sig = assertion(1, ch, 3)
	if _, _, e := f.r.SignInWithPasskeyPassFrom("", p, ch, id, cd, ad, sig); e == nil {
		t.Fatal("an assertion over the challenge carried a pass")
	}
	ch, _ = f.r.SignInChallenge(Assert)
	p, c = pbPass(t, origin, now.Add(-time.Millisecond), ch)
	id, cd, ad, sig = assertion(1, c, 4)
	if _, _, e := f.r.SignInWithPasskeyPassFrom("", p, ch, id, cd, ad, sig); e == nil {
		t.Fatal("an expired pass signed in")
	}
}

func TestPBStepUpsWithPass(t *testing.T) {
	f := setup(t)
	_, s := pbKeyDevice(t, f, 1, 8)
	now := pbNow(f)
	k := key(8)
	// The passkey step-up.
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	p, c := pbPass(t, origin, now.Add(time.Hour), ch)
	id, cd, ad, sig := assertion(1, c, 5)
	next, e := f.r.StepUpPass(s.ID, p, ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal("passkey step-up with pass:", e)
	}
	ch = challenge(t, f.r, Binding{SessionID: next.ID}, Assert)
	p, _ = pbPass(t, origin, now.Add(time.Hour), make([]byte, 32))
	id, cd, ad, sig = assertion(1, sha256Of(p), 6)
	if _, e := f.r.StepUpPass(next.ID, p, ch, id, cd, ad, sig); e == nil {
		t.Fatal("a pass whose nonce is not the challenge stepped up")
	}
	// The device-key step-up.
	ch = challenge(t, f.r, Binding{SessionID: next.ID}, DeviceKey)
	p, c = pbPass(t, origin, now.Add(time.Hour), ch)
	next2, e := f.r.DeviceKeyStepUpPass(next.ID, p, ch, pbPub(k), sign(k, unlockMessage(c)))
	if e != nil {
		t.Fatal("device-key step-up with pass:", e)
	}
	ch = challenge(t, f.r, Binding{SessionID: next2.ID}, DeviceKey)
	p, _ = pbPass(t, origin, now.Add(time.Hour), ch)
	if _, e := f.r.DeviceKeyStepUpPass(next2.ID, p, ch, pbPub(k), sign(k, unlockMessage(ch))); e == nil {
		t.Fatal("a device-key proof of the challenge carried a pass")
	}
}

func sha256Of(s string) []byte { c := sha256.Sum256([]byte(s)); return c[:] }

// endorsePasskey is seed's passkey proof of the version 2 endorse statement
// for target, labelled "lane-1" as enroll labels every device. PBc refuses
// it: Approve is the app's device key only.
func endorsePasskey(t testing.TB, seed byte, target agentproto.OwnerKey, count uint32) agentproto.OwnerProof {
	t.Helper()
	st, err := agentproto.EndorseStatementV2(origin, target, "lane-1")
	if err != nil {
		t.Fatal(err)
	}
	id, cd, ad, sig := assertion(seed, sha256Of(string(st)), count)
	b := base64.RawURLEncoding.EncodeToString
	return agentproto.OwnerProof{Kind: "passkey", CredentialID: b(id), ClientDataJSON: b(cd), AuthenticatorData: b(ad), Signature: b(sig)}
}

// endorseKey is k's version 2 approve proof for target, labelled "lane-1".
func endorseKey(t testing.TB, k *ecdsa.PrivateKey, target agentproto.OwnerKey) agentproto.OwnerProof {
	t.Helper()
	st, err := agentproto.EndorseStatementV2(origin, target, "lane-1")
	if err != nil {
		t.Fatal(err)
	}
	b := base64.RawURLEncoding.EncodeToString
	return agentproto.OwnerProof{Kind: "devicekey", PublicKey: b(pbPub(k)), Signature: b(sign(k, agentproto.DeviceKeyMessageV2("approve", origin, sha256Of(string(st)))))}
}

func passkeyOwner(seed byte) agentproto.OwnerKey {
	return agentproto.PasskeyOwner(bytes.Repeat([]byte{seed}, 16), pbPub(key(seed)))
}

func info(t testing.TB, f *fixture, id string) DeviceInfo {
	t.Helper()
	d, ok := f.r.DeviceInfo(id)
	if !ok {
		t.Fatal("no device", id)
	}
	return d
}

func TestPBEndorse(t *testing.T) {
	f := setup(t)
	a, as := pbKeyDevice(t, f, 1, 8)
	b, _ := pbKeyDevice(t, f, 2, 9)
	target := passkeyOwner(2)
	if got := info(t, f, b.ID).OwnerKeys; len(got) != 2 || got[1] != target {
		t.Fatalf("owner keys %+v", got)
	}
	// Refusals, before the good one.
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), passkeyOwner(3))); e == nil {
		t.Error("a proof for another key endorsed")
	}
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(9), target)); e == nil {
		t.Error("the target's own key endorsed it")
	}
	if e := f.r.Endorse(as.ID, a.ID, endorseKey(t, key(8), passkeyOwner(1))); e == nil {
		t.Error("a device endorsed itself")
	}
	if e := f.r.Endorse(as.ID, "missing", endorseKey(t, key(8), target)); e == nil {
		t.Error("an unknown target was endorsed")
	}
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(10), target)); e == nil {
		t.Error("a device key the acting device does not hold endorsed")
	}
	if len(info(t, f, b.ID).OwnerKeys) != 2 || len(f.r.Owners().Endorsements) != 0 {
		t.Fatal("a refused endorsement was stored")
	}
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), target)); e != nil {
		t.Fatal("endorse:", e)
	}
	o := f.r.Owners()
	if len(o.Endorsements) != 1 || o.Endorsements[0].Key != target || o.Endorsements[0].By != agentproto.DeviceKeyOwner(pbPub(key(8))) {
		t.Fatalf("owners %+v", o)
	}
	// Again replaces, never duplicates.
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), target)); e != nil {
		t.Fatal(e)
	}
	if n := len(f.r.Owners().Endorsements); n != 1 {
		t.Fatalf("%d endorsements after a repeat", n)
	}
	// A stale step-up is refused.
	f.clock.Advance(5*time.Minute + time.Second)
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), target)); e == nil || e.Error() != "device: stale step-up" {
		t.Errorf("stale step-up: %v", e)
	}
}

// Any one of the target's keys (at most 6 tried), by the acting device's device key.
func TestPBEndorseAnyTargetKey(t *testing.T) {
	f := setup(t)
	_, as := pbKeyDevice(t, f, 1, 8)
	b, bs := pbKeyDevice(t, f, 2, 9)
	keys := info(t, f, b.ID).OwnerKeys
	if len(keys) != 2 || keys[0] != agentproto.DeviceKeyOwner(pbPub(key(9))) || keys[1] != passkeyOwner(2) {
		t.Fatalf("owner keys order %+v", keys)
	}
	_ = bs
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), passkeyOwner(2))); e != nil {
		t.Fatal("endorsing the second key:", e)
	}
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), keys[0])); e != nil {
		t.Fatal("endorsing the first key:", e)
	}
	if n := len(f.r.Owners().Endorsements); n != 2 {
		t.Fatalf("%d endorsements", n)
	}
}

func TestPBEndorseLimitAndRevoked(t *testing.T) {
	f := setup(t)
	_, as := pbKeyDevice(t, f, 1, 8)
	b, _ := enroll(t, f, 2)
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), passkeyOwner(2))); e != nil {
		t.Fatal(e)
	}
	_, cs := enroll(t, f, 3)
	cs = step(t, f, cs, 3, 1)
	if e := f.r.Revoke(cs.ID, b.ID); e != nil {
		t.Fatal(e)
	}
	if e := f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), passkeyOwner(2))); e == nil {
		t.Error("a revoked device was endorsed")
	}
	// A revoked device's key leaves the owners list, and so does its endorsement.
	o := f.r.Owners()
	for _, k := range o.Keys {
		if k == passkeyOwner(2) {
			t.Fatal("a revoked key is listed")
		}
	}
	if len(o.Endorsements) != 0 {
		t.Fatalf("a revoked device's endorsement is listed: %+v", o.Endorsements)
	}
}

func TestPBEndorseCap(t *testing.T) {
	f := setup(t)
	b, _ := enroll(t, f, 2)
	var actors []session.Session
	for seed := byte(10); seed < 10+maxEndorsements+1; seed++ {
		_, s := pbKeyDevice(t, f, seed, seed+100)
		actors = append(actors, s)
	}
	for i, s := range actors {
		e := f.r.Endorse(s.ID, b.ID, endorseKey(t, key(byte(110+i)), passkeyOwner(2)))
		if i < maxEndorsements && e != nil {
			t.Fatalf("endorsement %d: %v", i, e)
		}
		if i == maxEndorsements && (e == nil || e.Error() != "device: endorsement limit") {
			t.Fatalf("over the cap: %v", e)
		}
	}
}

// The cap holds on load, with every endorsement otherwise valid.
func TestPBStateEndorsementCapOnLoad(t *testing.T) {
	f, writes := pbFrom(t, nil)
	b, _ := enroll(t, f, 2)
	for seed := byte(10); seed < 10+maxEndorsements; seed++ {
		_, s := pbKeyDevice(t, f, seed, seed+100)
		if e := f.r.Endorse(s.ID, b.ID, endorseKey(t, key(seed+100), passkeyOwner(2))); e != nil {
			t.Fatal(e)
		}
	}
	pbKeyDevice(t, f, 10+maxEndorsements, 110+maxEndorsements)
	full := (*writes)[len(*writes)-1]
	if _, _, _, err := decodeState(full, origin); err != nil {
		t.Fatal("a full list did not load:", err)
	}
	var m map[string]any
	json.Unmarshal(full, &m)
	for _, d := range m["devices"].([]any) {
		dm := d.(map[string]any)
		if list := dm["endorsements"].([]any); len(list) == maxEndorsements {
			by := key(110 + maxEndorsements)
			extra := agentproto.Endorsement{Key: passkeyOwner(2), By: agentproto.DeviceKeyOwner(pbPub(by)), Label: "lane-1", Proof: endorseKey(t, by, passkeyOwner(2))}
			dm["endorsements"] = append(list, extra)
		}
	}
	over, _ := json.Marshal(m)
	if _, _, _, err := decodeState(over, origin); err == nil {
		t.Fatal("one over the endorsement cap loaded")
	}
}

func TestPBOwnersList(t *testing.T) {
	f := setup(t)
	if o := f.r.Owners(); o.Keys == nil || o.Endorsements == nil || len(o.Keys) != 0 {
		t.Fatalf("empty owners %+v", o)
	}
	a, as := pbKeyDevice(t, f, 1, 8)
	b, _ := enroll(t, f, 2)
	o := f.r.Owners()
	if len(o.Keys) != 3 {
		t.Fatalf("keys %+v", o.Keys)
	}
	// Devices in id order, each device's keys device keys first.
	first, second := a, b
	if b.ID < a.ID {
		first, second = b, a
	}
	var want []agentproto.OwnerKey
	for _, d := range []Device{first, second} {
		want = append(want, info(t, f, d.ID).OwnerKeys...)
	}
	for i := range want {
		if o.Keys[i] != want[i] {
			t.Fatalf("keys order %+v want %+v", o.Keys, want)
		}
	}
	// Reset empties the list.
	_ = as
	if e := f.r.Reset(); e != nil {
		t.Fatal(e)
	}
	if o := f.r.Owners(); len(o.Keys) != 0 {
		t.Fatal("reset left keys")
	}
}

// roots builds a registry from a version-1 devices.json: every device in it
// becomes a root (Q3).
func pbV1(t *testing.T, seeds ...byte) []byte {
	t.Helper()
	type dev struct {
		ID         string         `json:"id"`
		Label      string         `json:"label"`
		IssuerID   string         `json:"issuerId"`
		Created    time.Time      `json:"created"`
		Revoked    bool           `json:"revoked"`
		Passkeys   []savedPasskey `json:"passkeys"`
		DeviceKeys [][]byte       `json:"deviceKeys"`
	}
	var devices []dev
	var used []string
	for _, s := range seeds {
		id := "dev-" + string(rune('a'+s))
		used = append(used, id)
		devices = append(devices, dev{ID: id, Label: "lane-1", Passkeys: []savedPasskey{{ID: bytes.Repeat([]byte{s}, 16), PublicKey: pbPub(key(s))}}, DeviceKeys: [][]byte{}})
	}
	b, _ := json.Marshal(map[string]any{"version": 1, "killed": false, "usedIds": used, "devices": devices})
	return b
}

func pbFrom(t *testing.T, saved []byte) (*fixture, *[][]byte) {
	t.Helper()
	f := setup(t)
	var writes [][]byte
	r, e := New(Config{Sessions: f.sessions, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Now: f.clock.Now, Random: &seededReader{}, Saved: saved, Save: func(b []byte) error {
		writes = append(writes, bytes.Clone(b))
		return nil
	}})
	if e != nil {
		t.Fatal(e)
	}
	f.r = r
	return f, &writes
}

func TestPBMigrationMarksRoots(t *testing.T) {
	f, writes := pbFrom(t, pbV1(t, 1, 2))
	for _, d := range f.r.Devices() {
		if !d.Endorsed {
			t.Fatalf("migrated device %s is not a root", d.ID)
		}
	}
	// A device paired after the migration is not, until a root endorses it.
	c, _ := enroll(t, f, 3)
	if info(t, f, c.ID).Endorsed {
		t.Fatal("a new device is endorsed")
	}
	if len(*writes) == 0 {
		t.Fatal("nothing saved")
	}
	last := (*writes)[len(*writes)-1]
	var v struct {
		Version int `json:"version"`
		Devices []struct {
			ID   string `json:"id"`
			Root bool   `json:"root"`
		} `json:"devices"`
	}
	if json.Unmarshal(last, &v) != nil || v.Version != 2 || len(v.Devices) != 3 {
		t.Fatalf("saved %s", last)
	}
	for _, d := range v.Devices {
		if d.Root != (d.ID != c.ID) {
			t.Fatalf("root flags %s", last)
		}
	}
	// Version 2 loads back unchanged, roots kept.
	g, _ := pbFrom(t, last)
	if !bytes.Equal(encodeState(g.r.state.devices, g.r.state.usedIDs, false), last) {
		t.Fatal("version 2 did not round-trip")
	}
}

func TestPBEndorsedChain(t *testing.T) {
	f, writes := pbFrom(t, pbV1(t, 1))
	root := f.r.Devices()[0]
	// The root's session: sign in with its passkey.
	ch, _ := f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	_, s, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	addKey(t, f, s.ID, 11)
	b, bs := pbKeyDevice(t, f, 2, 12)
	c, _ := enroll(t, f, 3)
	d, ds := pbKeyDevice(t, f, 4, 14)
	e5, _ := enroll(t, f, 5)
	// D (not endorsed) endorses E: no chain to a root.
	if err := f.r.Endorse(ds.ID, e5.ID, endorseKey(t, key(14), passkeyOwner(5))); err != nil {
		t.Fatal(err)
	}
	// Root endorses B, B endorses C.
	if err := f.r.Endorse(s.ID, b.ID, endorseKey(t, key(11), passkeyOwner(2))); err != nil {
		t.Fatal(err)
	}
	if err := f.r.Endorse(bs.ID, c.ID, endorseKey(t, key(12), passkeyOwner(3))); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{root.ID: true, b.ID: true, c.ID: true, d.ID: false, e5.ID: false}
	for _, x := range f.r.Devices() {
		if x.Endorsed != want[x.ID] {
			t.Errorf("%s endorsed %v, want %v", x.ID, x.Endorsed, want[x.ID])
		}
	}
	// Endorsements survive a restart, and stay strict.
	last := (*writes)[len(*writes)-1]
	g, _ := pbFrom(t, last)
	for _, x := range g.r.Devices() {
		if x.Endorsed != want[x.ID] {
			t.Errorf("after reload %s endorsed %v", x.ID, x.Endorsed)
		}
	}
	if len(g.r.Owners().Endorsements) != 3 {
		t.Fatalf("reloaded endorsements %+v", g.r.Owners().Endorsements)
	}
	// A revoked root no longer anchors the chain, and its endorsement of B
	// leaves the owners list with its key.
	if err := f.r.Revoke(bs.ID, root.ID); err != nil {
		t.Fatal(err)
	}
	for _, e := range f.r.Owners().Endorsements {
		if e.By == agentproto.DeviceKeyOwner(pbPub(key(11))) {
			t.Fatal("a revoked device's endorsement is listed")
		}
	}
	for _, x := range f.r.Devices() {
		if !x.Revoked && x.Endorsed {
			t.Errorf("%s still endorsed after its root was revoked", x.ID)
		}
	}
}

func TestPBStateV2Strict(t *testing.T) {
	f, writes := pbFrom(t, pbV1(t, 1))
	ch, _ := f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	_, s, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	addKey(t, f, s.ID, 11)
	b, _ := enroll(t, f, 2)
	if e := f.r.Endorse(s.ID, b.ID, endorseKey(t, key(11), passkeyOwner(2))); e != nil {
		t.Fatal(e)
	}
	good := (*writes)[len(*writes)-1]
	if _, _, _, err := decodeState(good, origin); err != nil {
		t.Fatal("good v2 refused:", err)
	}
	edit := func(fn func(m map[string]any)) []byte {
		var m map[string]any
		json.Unmarshal(good, &m)
		fn(m)
		out, _ := json.Marshal(m)
		return out
	}
	dev := func(m map[string]any, withEndorsement bool) map[string]any {
		for _, d := range m["devices"].([]any) {
			dm := d.(map[string]any)
			if (len(dm["endorsements"].([]any)) > 0) == withEndorsement {
				return dm
			}
		}
		t.Fatal("no such device")
		return nil
	}
	end := func(m map[string]any) map[string]any {
		return dev(m, true)["endorsements"].([]any)[0].(map[string]any)
	}
	bad := map[string][]byte{
		"unknown device field":  edit(func(m map[string]any) { dev(m, false)["x"] = 1 }),
		"null endorsements":     edit(func(m map[string]any) { dev(m, false)["endorsements"] = nil }),
		"no endorsements":       edit(func(m map[string]any) { delete(dev(m, false), "endorsements") }),
		"no root":               edit(func(m map[string]any) { delete(dev(m, false), "root") }),
		"root not bool":         edit(func(m map[string]any) { dev(m, false)["root"] = "yes" }),
		"unknown endorse field": edit(func(m map[string]any) { end(m)["x"] = 1 }),
		// Each with a proof that verifies, so only the named check refuses it.
		"key not the device's": edit(func(m map[string]any) {
			end(m)["key"], end(m)["proof"] = passkeyOwner(3), endorseKey(t, key(11), passkeyOwner(3))
		}),
		"by unknown": edit(func(m map[string]any) {
			end(m)["by"], end(m)["proof"] = agentproto.DeviceKeyOwner(pbPub(key(13))), endorseKey(t, key(13), passkeyOwner(2))
		}),
		"by the device itself": edit(func(m map[string]any) {
			end(m)["by"], end(m)["proof"] = passkeyOwner(2), endorsePasskey(t, 2, passkeyOwner(2), 9)
		}),
		// PBc: a proof that does not verify is dropped on load, not fatal
		// (owner_pbc_test.go).
		"bad key":     edit(func(m map[string]any) { end(m)["key"] = map[string]any{"kind": "passkey", "publicKey": "AA"} }),
		"label field": edit(func(m map[string]any) { end(m)["label"] = 7 }),
		"duplicate endorsement": edit(func(m map[string]any) {
			d := dev(m, true)
			d["endorsements"] = append(d["endorsements"].([]any), end(m))
		}),
		"version 3":         edit(func(m map[string]any) { m["version"] = 3 }),
		"v1 with v2 fields": edit(func(m map[string]any) { m["version"] = 1 }),
		"version as string": edit(func(m map[string]any) { m["version"] = "2" }),
		"trailing":          append(bytes.Clone(good), []byte(" {}")...),
	}
	for name, body := range bad {
		if _, _, _, err := decodeState(body, origin); err == nil {
			t.Errorf("%s: loaded", name)
		}
	}
	// A proof checked for another origin does not verify: PBc drops it.
	if devices, _, _, dropped, err := decodeStateDropping(good, "https://other.invalid:8843"); err != nil || dropped != 1 {
		t.Errorf("endorsements for another origin: %d dropped, %v", dropped, err)
	} else {
		for _, d := range devices {
			if len(d.Endorsements) != 0 {
				t.Error("an endorsement for another origin was kept")
			}
		}
	}
}
