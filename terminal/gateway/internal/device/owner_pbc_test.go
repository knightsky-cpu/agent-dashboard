package device

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// PBc (docs/briefs/pbc-purpose-signing.md, PBc-go items 2 and 3): a device
// key's unlock with a pass is the version 2 unlock message; an endorsement
// is only a device key's version 2 approve proof over the statement with the
// target's current label; stored endorsements no longer valid are dropped
// on load, not fatal. Every key here is made from a test seed.

func unlockMessage(c []byte) []byte { return agentproto.DeviceKeyMessageV2("unlock", origin, c) }

// approveProof is seed's device-key proof, for purpose, of the version 2
// endorse statement for target and label.
func approveProof(t testing.TB, seed byte, purpose string, target agentproto.OwnerKey, label string) agentproto.OwnerProof {
	t.Helper()
	st, err := agentproto.EndorseStatementV2(origin, target, label)
	if err != nil {
		t.Fatal(err)
	}
	b := base64.RawURLEncoding.EncodeToString
	return agentproto.OwnerProof{Kind: "devicekey", PublicKey: b(pbPub(key(seed))), Signature: b(sign(key(seed), agentproto.DeviceKeyMessageV2(purpose, origin, sha256Of(string(st)))))}
}

func keyOwner(seed byte) agentproto.OwnerKey { return agentproto.DeviceKeyOwner(pbPub(key(seed))) }

func TestPBCUnlockWithKeyAndPass(t *testing.T) {
	f := setup(t)
	_, s := pbKeyDevice(t, f, 1, 8)
	k := key(8)
	now := pbNow(f)
	signIn := func(message func(p string, ch []byte) []byte) error {
		t.Helper()
		ch, e := f.r.SignInChallenge(DeviceKey)
		if e != nil {
			t.Fatal(e)
		}
		p, _ := pbPass(t, origin, now.Add(time.Hour), ch)
		_, _, e = f.r.SignInWithKeyPassFrom("", p, ch, pbPub(k), sign(k, message(p, ch)))
		return e
	}
	if e := signIn(func(p string, _ []byte) []byte { return unlockMessage(sha256Of(p)) }); e != nil {
		t.Fatal("a version 2 unlock sign-in:", e)
	}
	refused := map[string]func(p string, ch []byte) []byte{
		"version 1 assert of the pass": func(p string, _ []byte) []byte { return keyMessage("assert", sha256Of(p)) },
		"approve of the pass":          func(p string, _ []byte) []byte { return agentproto.DeviceKeyMessageV2("approve", origin, sha256Of(p)) },
		"unlock of the challenge":      func(_ string, ch []byte) []byte { return unlockMessage(ch) },
	}
	for name, m := range refused {
		if e := signIn(m); e == nil {
			t.Errorf("sign-in with %s", name)
		}
	}
	// Without a pass, sign-in stays the version 1 assert of the challenge.
	ch, _ := f.r.SignInChallenge(DeviceKey)
	if _, _, e := f.r.SignInWithKeyPassFrom("", "", ch, pbPub(k), sign(k, keyMessage("assert", ch))); e != nil {
		t.Fatal("raw sign-in:", e)
	}
	ch, _ = f.r.SignInChallenge(DeviceKey)
	if _, _, e := f.r.SignInWithKeyPassFrom("", "", ch, pbPub(k), sign(k, unlockMessage(ch))); e == nil {
		t.Error("a raw sign-in took a version 2 unlock message")
	}
	// The step-up, the same way.
	stepUp := func(id string, pass bool, message func(p string, ch []byte) []byte) (string, error) {
		t.Helper()
		ch := challenge(t, f.r, Binding{SessionID: id}, DeviceKey)
		p := ""
		if pass {
			p, _ = pbPass(t, origin, now.Add(time.Hour), ch)
		}
		next, e := f.r.DeviceKeyStepUpPass(id, p, ch, pbPub(k), sign(k, message(p, ch)))
		if e != nil {
			return id, e
		}
		return next.ID, nil
	}
	id, e := stepUp(s.ID, true, func(p string, _ []byte) []byte { return unlockMessage(sha256Of(p)) })
	if e != nil {
		t.Fatal("a version 2 unlock step-up:", e)
	}
	for name, m := range refused {
		if _, e := stepUp(id, true, m); e == nil {
			t.Errorf("step-up with %s", name)
		}
	}
	if id, e = stepUp(id, false, func(_ string, ch []byte) []byte { return keyMessage("assert", ch) }); e != nil {
		t.Fatal("raw step-up:", e)
	}
	if _, e := stepUp(id, false, func(_ string, ch []byte) []byte { return unlockMessage(ch) }); e == nil {
		t.Error("a raw step-up took a version 2 unlock message")
	}
}

// The hub's pass window: at most 1 h 2 min ahead of its clock.
func TestPBCPassAheadOnHub(t *testing.T) {
	f := setup(t)
	pbKeyDevice(t, f, 1, 8)
	k := key(8)
	try := func(ahead time.Duration) error {
		t.Helper()
		ch, _ := f.r.SignInChallenge(DeviceKey)
		p, c := pbPass(t, origin, pbNow(f).Add(ahead), ch)
		_, _, e := f.r.SignInWithKeyPassFrom("", p, ch, pbPub(k), sign(k, unlockMessage(c)))
		return e
	}
	if e := try(time.Hour + 2*time.Minute); e != nil {
		t.Fatal("a pass exactly 1 h 2 min ahead:", e)
	}
	if e := try(time.Hour + 2*time.Minute + time.Millisecond); e == nil {
		t.Fatal("a pass 1 ms past 1 h 2 min ahead signed in")
	}
}

func TestPBCEndorseApproveOnly(t *testing.T) {
	f := setup(t)
	_, as := pbKeyDevice(t, f, 1, 8)
	b, _ := pbKeyDevice(t, f, 2, 9)
	target := keyOwner(9)
	label := info(t, f, b.ID).Label
	// A passkey proof is refused before anything else is checked: Approve is in the app.
	if e := f.r.Endorse(as.ID, b.ID, endorsePasskey(t, 1, target, 7)); !errors.Is(e, ErrApproveInApp) {
		t.Fatalf("passkey proof: %v", e)
	}
	refused := map[string]agentproto.OwnerProof{
		"unlock of the statement": approveProof(t, 8, "unlock", target, label),
		"another label":           approveProof(t, 8, "approve", target, "lane-9"),
		"another key's statement": approveProof(t, 8, "approve", keyOwner(10), label),
		"a key not the actor's":   approveProof(t, 10, "approve", target, label),
		"version 1":               endorseV1(t, 8, target),
	}
	for name, p := range refused {
		if e := f.r.Endorse(as.ID, b.ID, p); e == nil || errors.Is(e, ErrApproveInApp) {
			t.Errorf("%s: %v", name, e)
		}
	}
	if n := len(f.r.Owners().Endorsements); n != 0 {
		t.Fatalf("%d refused endorsements stored", n)
	}
	if e := f.r.Endorse(as.ID, b.ID, approveProof(t, 8, "approve", target, label)); e != nil {
		t.Fatal("a good approve:", e)
	}
	o := f.r.Owners()
	if len(o.Endorsements) != 1 || o.Endorsements[0].Key != target || o.Endorsements[0].By != keyOwner(8) || o.Endorsements[0].Label != label {
		t.Fatalf("stored %+v", o.Endorsements)
	}
	// The step-up stays: a stale one is refused for a device key.
	f.clock.Advance(5*time.Minute + time.Second)
	if e := f.r.Endorse(as.ID, b.ID, approveProof(t, 8, "approve", target, label)); e == nil || e.Error() != "device: stale step-up" {
		t.Fatalf("stale step-up: %v", e)
	}
	// A passkey proof says approve_in_app even then.
	if e := f.r.Endorse(as.ID, b.ID, endorsePasskey(t, 1, target, 9)); !errors.Is(e, ErrApproveInApp) {
		t.Fatalf("stale passkey proof: %v", e)
	}
}

// The statement names the target's own label, which the hub takes from the
// target, never from the acting device or the request.
func TestPBCEndorseUsesTargetLabel(t *testing.T) {
	f := setup(t)
	_, as := pbKeyDevice(t, f, 1, 8)
	g := pairingGrant(t, f, as.ID)
	p, _, e := finishPair(t, f, g, "lane-2", challenge(t, f.r, Binding{GrantID: g}, DeviceKey), 9, true)
	if e != nil {
		t.Fatal(e)
	}
	as = step(t, f, as, 1, 5)
	if e := f.r.Endorse(as.ID, p.ID, approveProof(t, 8, "approve", keyOwner(9), "lane-1")); e == nil {
		t.Fatal("the acting device's label approved the target")
	}
	if e := f.r.Endorse(as.ID, p.ID, approveProof(t, 8, "approve", keyOwner(9), "lane-2")); e != nil {
		t.Fatal("the target's label:", e)
	}
	if o := f.r.Owners(); len(o.Endorsements) != 1 || o.Endorsements[0].Label != "lane-2" {
		t.Fatalf("stored %+v", o.Endorsements)
	}
}

// endorseV1 is seed's version 1 endorsement proof of target: the old assert
// message over the old endorse statement.
func endorseV1(t testing.TB, seed byte, target agentproto.OwnerKey) agentproto.OwnerProof {
	t.Helper()
	c, err := target.Canonical()
	if err != nil {
		t.Fatal(err)
	}
	st := "lab-term-endorse-v1\n" + origin + "\n" + string(c)
	b := base64.RawURLEncoding.EncodeToString
	return agentproto.OwnerProof{Kind: "devicekey", PublicKey: b(pbPub(key(seed))), Signature: b(sign(key(seed), keyMessage("assert", sha256Of(st))))}
}

// Endorsements no longer valid (a passkey's, a version 1 device key's) are
// dropped on load and counted; the hub starts; roots and the endorsed chain
// use only the valid ones; the next save writes the file without them.
func TestPBCDroppedEndorsementsOnLoad(t *testing.T) {
	f, writes := pbFrom(t, pbV1(t, 1))
	root := f.r.Devices()[0]
	ch, _ := f.r.SignInChallenge(Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	_, rs, e := f.r.SignInWithPasskey(ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	addKey(t, f, rs.ID, 11)
	b, _ := enroll(t, f, 2)
	c, _ := enroll(t, f, 3)
	d, _ := pbKeyDevice(t, f, 4, 14)
	if e := f.r.Endorse(rs.ID, b.ID, approveProof(t, 11, "approve", passkeyOwner(2), "lane-1")); e != nil {
		t.Fatal(e)
	}
	good := (*writes)[len(*writes)-1]
	// Add, as PB stored them: the root's passkey endorsing C, the root's
	// device key endorsing D in version 1.
	var m map[string]any
	if err := json.Unmarshal(good, &m); err != nil {
		t.Fatal(err)
	}
	add := func(target string, e agentproto.Endorsement) {
		for _, x := range m["devices"].([]any) {
			dm := x.(map[string]any)
			if dm["id"] == target {
				dm["endorsements"] = append(dm["endorsements"].([]any), e)
			}
		}
	}
	// Each with the device's own label, so only its proof drops it.
	add(c.ID, agentproto.Endorsement{Key: passkeyOwner(3), By: passkeyOwner(1), Label: "lane-1", Proof: endorsePasskey(t, 1, passkeyOwner(3), 5)})
	add(d.ID, agentproto.Endorsement{Key: keyOwner(14), By: keyOwner(11), Label: "lane-1", Proof: endorseV1(t, 11, keyOwner(14))})
	// And one signed well, but for a label that is not the device's.
	add(c.ID, agentproto.Endorsement{Key: passkeyOwner(3), By: keyOwner(11), Label: "lane-9", Proof: approveProof(t, 11, "approve", passkeyOwner(3), "lane-9")})
	old, _ := json.Marshal(m)
	g, gw := pbFrom(t, old)
	if n := g.r.Counts().DroppedEndorsements; n != 3 {
		t.Fatalf("dropped %d, want 3", n)
	}
	o := g.r.Owners()
	if len(o.Endorsements) != 1 || o.Endorsements[0].Key != passkeyOwner(2) {
		t.Fatalf("loaded endorsements %+v", o.Endorsements)
	}
	want := map[string]bool{root.ID: true, b.ID: true, c.ID: false, d.ID: false}
	for _, x := range g.r.Devices() {
		if x.Endorsed != want[x.ID] {
			t.Errorf("%s endorsed %v, want %v", x.ID, x.Endorsed, want[x.ID])
		}
	}
	// The next save writes the file without them, even with nothing else changed.
	if e := g.r.Revoke("no-such-session", "no-such-device"); e == nil {
		t.Fatal("a revoke by no session succeeded")
	}
	if len(*gw) == 0 {
		t.Fatal("the file was not written without the dropped endorsements")
	}
	saved := (*gw)[len(*gw)-1]
	if !bytes.Equal(saved, good) {
		t.Fatalf("saved\n%s\nwant\n%s", saved, good)
	}
	h, _ := pbFrom(t, saved)
	if n := h.r.Counts().DroppedEndorsements; n != 0 {
		t.Fatalf("dropped %d after the rewrite", n)
	}
	// A clean file drops nothing.
	if n := f.r.Counts().DroppedEndorsements; n != 0 {
		t.Fatalf("a fresh registry dropped %d", n)
	}
}
