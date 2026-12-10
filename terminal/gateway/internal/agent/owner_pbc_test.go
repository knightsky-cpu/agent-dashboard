package agent

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// PBc (docs/briefs/pbc-purpose-signing.md, PBc-go item 4): the agent adds a
// key only through a version 2 approve endorsement by a still-pinned device
// key, and checks a pass's device-key proof against the version 2 unlock
// message. Every other endorsement is ignored, and ignoring it never makes
// the agent trust nothing. All keys are made for the test.

// v1Endorse is by's version 1 endorsement of key: the old assert message over
// the old endorse statement, as PB stored them.
func v1Endorse(t *testing.T, by *ecdsa.PrivateKey, origin string, key agentproto.OwnerKey) agentproto.Endorsement {
	t.Helper()
	c, err := key.Canonical()
	if err != nil {
		t.Fatal(err)
	}
	st := sha256.Sum256([]byte("lab-term-endorse-v1\n" + origin + "\n" + string(c)))
	h := sha256.Sum256([]byte("lab-term-devicekey-v1\nassert\n" + origin + "\n" + b64(st[:])))
	sig, err := ecdsa.SignASN1(rand.Reader, by, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return agentproto.Endorsement{Key: key, By: ownerOf(by), Proof: agentproto.OwnerProof{Kind: "devicekey", PublicKey: b64(agentproto.MarshalPublic(&by.PublicKey)), Signature: b64(sig)}}
}

func TestPBCOnlyApproveEndorsementsAdd(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, o2, o3, o4, o5 := newKey(t), newKey(t), newKey(t), newKey(t), newKey(t)
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
	listed := []agentproto.OwnerKey{ownerOf(o1), ownerOf(o2), ownerOf(o3), ownerOf(o4), ownerOf(o5)}
	// o3: an unlock signature over the approve statement.
	st3, _ := agentproto.EndorseStatementV2(ownerOrigin, ownerOf(o3), "lane-2")
	unlockSigned := agentproto.Endorsement{Key: ownerOf(o3), By: ownerOf(o1), Label: "lane-2", Proof: deviceProof(t, o1, "unlock", ownerOrigin, st3)}
	// o4: a good approve endorsement whose label was changed after signing.
	relabelled := endorse(t, o1, ownerOrigin, ownerOf(o4))
	relabelled.Label = "lane-3"
	// o2: a version 1 endorsement; o5: a good version 2 one, after the rest.
	a.ownersFrame(owners(listed, v1Endorse(t, o1, ownerOrigin, ownerOf(o2)), unlockSigned, relabelled, endorse(t, o1, ownerOrigin, ownerOf(o5))))
	keys, _ := pinnedFile(t, dir)
	if !sameKeys(keys, []agentproto.OwnerKey{ownerOf(o1), ownerOf(o5)}) {
		t.Fatalf("pinned %v, want o1 and o5 only", keys)
	}
	// The ignored endorsements did not make the agent trust nothing.
	if !a.authorize(signedAt(t, o1, a), "attach", "lab-term-1") || !a.authorize(signedAt(t, o5, a), "attach", "lab-term-1") {
		t.Fatal("the pinned keys no longer authorize")
	}
	for _, k := range []*ecdsa.PrivateKey{o2, o3, o4} {
		if a.authorize(signedAt(t, k, a), "attach", "lab-term-1") {
			t.Error("a key with a refused endorsement authorized")
		}
	}
}

// A passkey never approves, even a pinned one; its pass still unlocks.
func TestPBCPasskeyEndorsementIgnored(t *testing.T) {
	a, dir, _ := ownerAgent(t)
	o1, o2, p := newKey(t), newKey(t), newKey(t)
	id := make([]byte, 20)
	rand.Read(id)
	pk := agentproto.PasskeyOwner(id, agentproto.MarshalPublic(&p.PublicKey))
	a.ownersBegin()
	a.ownersFrame(owners([]agentproto.OwnerKey{pk, ownerOf(o1)}))
	st, _ := agentproto.EndorseStatementV2(ownerOrigin, ownerOf(o2), "lane-2")
	e := agentproto.Endorsement{Key: ownerOf(o2), By: pk, Label: "lane-2", Proof: passkeyProof(t, p, id, ownerOrigin, "hub.example.test", st)}
	a.ownersFrame(owners([]agentproto.OwnerKey{pk, ownerOf(o1), ownerOf(o2)}, e))
	if keys, _ := pinnedFile(t, dir); !sameKeys(keys, []agentproto.OwnerKey{pk, ownerOf(o1)}) {
		t.Fatalf("a passkey's endorsement added a key: %v", keys)
	}
	// The pinned passkey's pass is checked as before.
	f := signedAt(t, o1, a)
	proof := passkeyProof(t, p, id, ownerOrigin, "hub.example.test", []byte(f.Pass))
	f.Proof = &proof
	if !a.authorize(f, "attach", "lab-term-1") {
		t.Fatal("a pinned passkey's pass was refused")
	}
}

// A pass's device-key proof is the version 2 unlock message, nothing else.
func TestPBCPassProofIsUnlock(t *testing.T) {
	owner := newKey(t)
	a, _ := pinned(t, owner)
	with := func(proof func(pass string) agentproto.OwnerProof) bool {
		t.Helper()
		f := signedAt(t, owner, a)
		p := proof(f.Pass)
		f.Proof = &p
		return a.authorize(f, "attach", "lab-term-1")
	}
	if !with(func(pass string) agentproto.OwnerProof {
		return deviceProof(t, owner, "unlock", ownerOrigin, []byte(pass))
	}) {
		t.Fatal("an unlock proof was refused")
	}
	if with(func(pass string) agentproto.OwnerProof {
		return deviceProof(t, owner, "approve", ownerOrigin, []byte(pass))
	}) {
		t.Error("an approve signature over the pass was accepted")
	}
	if with(func(pass string) agentproto.OwnerProof {
		c := sha256.Sum256([]byte(pass))
		h := sha256.Sum256([]byte("lab-term-devicekey-v1\nassert\n" + ownerOrigin + "\n" + b64(c[:])))
		sig, _ := ecdsa.SignASN1(rand.Reader, owner, h[:])
		return agentproto.OwnerProof{Kind: "devicekey", PublicKey: b64(agentproto.MarshalPublic(&owner.PublicKey)), Signature: b64(sig)}
	}) {
		t.Error("a version 1 assert proof of the pass was accepted")
	}
}
