package api

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agent"
	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// PB on the hub's routes (docs/briefs/pb-owner-pass.md, items 1, 2 and 4,
// and the lead's rulings Q1 to Q4). Every key is made for the test.

// passFor is a pass around the issued challenge ch, by the fixture's session
// key, and C = SHA-256(pass), the challenge the owner's proof covers.
func (f *fixture) passFor(t *testing.T, ch []byte, expires time.Time) (string, []byte) {
	t.Helper()
	if f.sessionKey == nil {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		f.sessionKey = k
	}
	pass, err := agentproto.PassStatement(origin, agentproto.MarshalPublic(&f.sessionKey.PublicKey), expires.UnixMilli(), ch)
	if err != nil {
		t.Fatal(err)
	}
	c := sha256.Sum256([]byte(pass))
	return pass, c[:]
}

// tab is the page's tab for one ticket or end, signed by the session key.
func (f *fixture) tab(t *testing.T, purpose, machine, shell string) map[string]any {
	t.Helper()
	if f.sessionKey == nil {
		f.passFor(t, make([]byte, 32), f.clock().Add(time.Hour))
	}
	nonce := make([]byte, 16)
	rand.Read(nonce)
	ts := f.clock().UnixMilli()
	st, err := agentproto.TabStatement(origin, purpose, machine, shell, nonce, ts)
	if err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256(st)
	r, s, err := ecdsa.Sign(rand.Reader, f.sessionKey, h[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return map[string]any{"nonce": encode(nonce), "ts": ts, "signature": encode(sig)}
}

// tabbed adds a tab to an agent machine's ticket or end body.
func (f *fixture) tabbed(t *testing.T, purpose string, body map[string]any) map[string]any {
	t.Helper()
	shell, _ := body["shell"].(string)
	if purpose == "end" {
		shell, _ = body["name"].(string)
	}
	body["tab"] = f.tab(t, purpose, body["machine"].(string), shell)
	return body
}

// stepPlain is today's step-up, with no pass.
func (f *fixture) stepPlain(t *testing.T, count uint32) {
	t.Helper()
	options := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)
	ch := decode(t, options["challenge"])
	id, cd, ad, sig := assertion(f.seed, ch, count)
	f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 200)
}

func errorBody(t *testing.T, out map[string]any, want map[string]any) {
	t.Helper()
	if !reflect.DeepEqual(out, want) {
		t.Fatalf("body %v, want %v", out, want)
	}
}

func TestPBTicketAndEndNeedPassAndTab(t *testing.T) {
	f := setup(t)
	f.enrollAgent(t, "beta", newAgentKey(t))
	f.enroll(t)
	f.stepPlain(t, 1)
	owner := map[string]any{"error": "owner_unverified"}
	// No pass with the session: owner_unverified, with or without a tab.
	errorBody(t, f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 403), owner)
	errorBody(t, f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-1"}), 403), owner)
	// The hub's own shells are unchanged: no pass, no tab.
	name := f.request(t, "POST", "/api/shells", map[string]any{}, 201)["name"].(string)
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": name}, 200)
	f.request(t, "POST", "/api/ticket", map[string]any{"machine": "alpha", "shell": name}, 200)
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": name}, 204)
	// With a pass, a missing tab is still owner_unverified.
	f.step(t, 2)
	errorBody(t, f.request(t, "POST", "/api/ticket", map[string]any{"machine": "beta", "shell": "lab-term-1"}, 403), owner)
	errorBody(t, f.request(t, "POST", "/api/shells/end", map[string]any{"machine": "beta", "name": "lab-term-1"}, 403), owner)
	// With both, the request reaches the agent (offline here).
	f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 503)
	f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-1"}), 503)
	// A malformed ticket is still a bad request first.
	f.request(t, "POST", "/api/ticket", map[string]any{"machine": "beta", "shell": "bad name"}, 400)
	// Listing and creating stay unsigned.
	f.request(t, "GET", "/api/shells?machine=beta", nil, 503)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 503)
}

func TestPBExpiredPassNamed(t *testing.T) {
	f := setup(t)
	f.enrollAgent(t, "beta", newAgentKey(t))
	f.enroll(t)
	f.step(t, 1)
	body := func() map[string]any {
		return f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"})
	}
	// A step-up whose pass ends in 10 minutes.
	options := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)
	ch := decode(t, options["challenge"])
	pass, c := f.passFor(t, ch, f.clock().Add(10*time.Minute))
	id, cd, ad, sig := assertion(f.seed, c, 2)
	f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig), "pass": pass}, 200)
	f.advance(9 * time.Minute)
	f.stepPlain(t, 3) // no new pass: the old one is kept
	f.advance(time.Minute - time.Millisecond)
	f.request(t, "POST", "/api/ticket", body(), 503)
	f.advance(time.Millisecond)
	errorBody(t, f.request(t, "POST", "/api/ticket", body(), 403), map[string]any{"error": "owner_unverified", "expired": true})
	// Dropped: the next answer no longer names an expired pass.
	errorBody(t, f.request(t, "POST", "/api/ticket", body(), 403), map[string]any{"error": "owner_unverified"})
}

func TestPBPassRefusedAtUnlock(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.stepPlain(t, 1)
	options := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)
	ch := decode(t, options["challenge"])
	// A pass whose nonce is not this ceremony's challenge.
	other := make([]byte, 32)
	pass, c := f.passFor(t, other, f.clock().Add(time.Hour))
	id, cd, ad, sig := assertion(f.seed, c, 2)
	old := f.cookie.Value
	f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig), "pass": pass}, 403)
	if f.cookie.Value != old {
		t.Fatal("a refused pass stepped up")
	}
	// A pass that is not a string is a bad request.
	f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig), "pass": 5}, 400)
}

func TestPBSignInKeepsPass(t *testing.T) {
	f := setup(t)
	f.enrollAgent(t, "beta", newAgentKey(t))
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	f.cookie = nil
	ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	pass, c := f.passFor(t, ch, f.clock().Add(time.Hour))
	f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.signV2(t, "unlock", c)), "pass": pass}, 200)
	f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 503)
	stored, ok := f.api.pass(f.cookie.Value)
	want := agentproto.OwnerProof{Kind: "devicekey", PublicKey: encode(key.public()), Signature: stored.proof.Signature}
	if !ok || stored.pass != pass || stored.proof != want || !agentproto.VerifyOwnerProof(agentproto.PurposeUnlock, origin, agentproto.DeviceKeyOwner(key.public()), stored.proof, []byte(pass)) {
		t.Fatalf("stored %+v", stored)
	}
	// A passkey sign-in too.
	f2 := setup(t)
	f2.enroll(t)
	f2.step(t, 1)
	f2.cookie = nil
	ch = decode(t, f2.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	pass, c = f2.passFor(t, ch, f2.clock().Add(time.Hour))
	id, cd, ad, sig := assertion(f2.seed, c, 2)
	f2.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig), "pass": pass}, 200)
	stored, ok = f2.api.pass(f2.cookie.Value)
	if !ok || stored.pass != pass || stored.proof != (agentproto.OwnerProof{Kind: "passkey", CredentialID: encode(id), ClientDataJSON: encode(cd), AuthenticatorData: encode(ad), Signature: encode(sig)}) {
		t.Fatalf("passkey stored %+v", stored)
	}
	// Sign-out ends the session, and its pass with it.
	f2.table.Revoke(f2.cookie.Value)
	if _, ok := f2.api.pass(f2.cookie.Value); ok {
		t.Fatal("an ended session kept its pass")
	}
}

func TestPBStepUpKeyStoresAndReplaces(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	unlock := func(withPass bool) string {
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		body := map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}
		pass := ""
		if withPass {
			var c []byte
			pass, c = f.passFor(t, ch, f.clock().Add(time.Hour))
			body["signature"], body["pass"] = encode(key.signV2(t, "unlock", c)), pass
		}
		f.request(t, "POST", "/api/stepup/key", body, 200)
		return pass
	}
	first := unlock(true)
	if got, _ := f.api.pass(f.cookie.Value); got.pass != first {
		t.Fatal("app-key step-up did not keep its pass")
	}
	second := unlock(true)
	if got, _ := f.api.pass(f.cookie.Value); got.pass != second || second == first {
		t.Fatal("a newer pass did not replace the older")
	}
	unlock(false)
	if got, _ := f.api.pass(f.cookie.Value); got.pass != second {
		t.Fatal("a step-up without a pass dropped the session's pass")
	}
}

func TestPBPayloadStrict(t *testing.T) {
	f := setup(t)
	f.enrollAgent(t, "beta", newAgentKey(t))
	f.enroll(t)
	f.step(t, 1)
	for _, tab := range []any{
		map[string]any{"nonce": "n", "ts": "5", "signature": "s"},
		map[string]any{"nonce": "n", "ts": 5, "signature": "s", "x": 1},
		"tab",
	} {
		f.request(t, "POST", "/api/ticket", map[string]any{"machine": "beta", "shell": "lab-term-1", "tab": tab}, 400)
	}
	f.request(t, "POST", "/api/devices/endorse", map[string]any{"target": "x", "proof": map[string]any{"kind": "devicekey", "x": 1}}, 400)
}

func TestPBDevicesAndEndorse(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t)) // the browser enrolled (seed 1), then the phone paired
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 200)
	// The phone's session lists both, with their owner keys.
	list := f.request(t, "GET", "/api/devices", nil, 200)["devices"].([]any)
	var browser map[string]any
	for _, d := range list {
		m := d.(map[string]any)
		if m["self"] == false {
			browser = m
		}
		// PBb F7: the fresh hub's first device (the browser) is a root; the
		// phone it paired is not endorsed.
		if m["endorsed"] != (m["self"] == false) {
			t.Fatalf("endorsed on a fresh hub: %v", m)
		}
	}
	keys := browser["ownerKeys"].([]any)
	wantKey := agentproto.PasskeyOwner(bytesOf(f.seed), pubOf(f.seed))
	if len(keys) != 1 || keys[0].(map[string]any)["kind"] != "passkey" || keys[0].(map[string]any)["credentialId"] != wantKey.CredentialID || keys[0].(map[string]any)["publicKey"] != wantKey.PublicKey {
		t.Fatalf("browser owner keys %v", keys)
	}
	// PBc: the app's version 2 approve, over the statement with the label.
	st, _ := agentproto.EndorseStatementV2(origin, wantKey, browser["label"].(string))
	c := sha256.Sum256(st)
	proof := map[string]any{"kind": "devicekey", "publicKey": encode(key.public()), "signature": encode(key.signV2(t, "approve", c[:]))}
	target := browser["id"].(string)
	f.request(t, "POST", "/api/devices/endorse", map[string]any{"target": target}, 400)
	bad := map[string]any{"kind": "devicekey", "publicKey": encode(key.public()), "signature": encode(key.signV2(t, "approve", make([]byte, 32)))}
	wantCode(t, f.request(t, "POST", "/api/devices/endorse", map[string]any{"target": target, "proof": bad}, 403), "forbidden")
	f.request(t, "POST", "/api/devices/endorse", map[string]any{"target": target, "proof": proof}, 204)
	owners := f.devices.Owners()
	if len(owners.Endorsements) != 1 || owners.Endorsements[0].Key != wantKey || owners.Endorsements[0].By != agentproto.DeviceKeyOwner(key.public()) || owners.Endorsements[0].Label != "lane-1" {
		t.Fatalf("stored %+v", owners)
	}
	// A stale step-up asks for an unlock.
	f.advance(StepWindow + time.Second)
	wantCode(t, f.request(t, "POST", "/api/devices/endorse", map[string]any{"target": target, "proof": proof}, 403), "stepup_required")
}

func bytesOf(seed byte) []byte {
	b := make([]byte, 16)
	for i := range b {
		b[i] = seed
	}
	return b
}

func pubOf(seed byte) []byte {
	k := key(seed)
	return elliptic.Marshal(elliptic.P256(), k.X, k.Y)
}

// The hub's agent link: the hello's owner status, the owners frame after
// ready, and the agent's "unauthorized" as owner_unverified.
func TestPBAgentLinkOwners(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	f.enroll(t)
	f.step(t, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// A malformed owner status is refused at the handshake.
	bad := newFakeAgent(t, server, "beta", k)
	if err := bad.connect(ctx, func(ch []byte) agentproto.Frame {
		h := bad.hello(ch)
		h.Owner = "x"
		return h
	}); err == nil {
		t.Fatal("a malformed owner status connected")
	}
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, func(ch []byte) agentproto.Frame {
		h := a.hello(ch)
		h.Owner = "1:abcdef01"
		return h
	}); err != nil {
		t.Fatal(err)
	}
	var got agentproto.Frame
	select {
	case got = <-a.owners:
	case <-ctx.Done():
		t.Fatal("no owners frame after ready")
	}
	if want := f.devices.Owners(); got.Owners == nil || !reflect.DeepEqual(*got.Owners, want) || len(want.Keys) != 1 {
		t.Fatalf("owners %+v, want %+v", got.Owners, want)
	}
	if m := f.api.config.Agents.Machines(); len(m) != 1 || m[0].Owner != "1:abcdef01" {
		t.Fatalf("machines %+v", m)
	}
	// Each attach and end carries the session's pass and proof and the request's tab.
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta", "name": "lab-term-1"}, 201)
	body := f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-1"})
	a.mu.Lock()
	a.refuse = "unauthorized"
	a.mu.Unlock()
	errorBody(t, f.request(t, "POST", "/api/shells/end", body, 403), map[string]any{"error": "owner_unverified"})
	a.mu.Lock()
	end := a.ends[len(a.ends)-1]
	a.refuse = ""
	a.mu.Unlock()
	stored, _ := f.api.pass(f.cookie.Value)
	tab := body["tab"].(map[string]any)
	if end.Pass != stored.pass || end.Proof == nil || *end.Proof != stored.proof || end.Tab == nil || end.Tab.Nonce != tab["nonce"] || end.Tab.Signature != tab["signature"] || end.Tab.Ts != tab["ts"].(int64) {
		t.Fatalf("end frame %+v", end)
	}
	body = f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"})
	ticket := f.request(t, "POST", "/api/ticket", body, 200)["ticket"].(string)
	phone, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if err != nil {
		t.Fatal(err)
	}
	defer phone.CloseNow()
	if err := phone.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":2,"cols":3}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-a.streams:
	case <-ctx.Done():
		t.Fatal("no stream")
	}
	a.mu.Lock()
	attach := a.attachs[len(a.attachs)-1]
	a.mu.Unlock()
	tab = body["tab"].(map[string]any)
	if attach.Pass != stored.pass || attach.Proof == nil || *attach.Proof != stored.proof || attach.Tab == nil || attach.Tab.Nonce != tab["nonce"] {
		t.Fatalf("attach frame %+v", attach)
	}
}

// pbStateDir is a real agent's fresh state folder.
func pbStateDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "state")
	if err := agent.PrepareStateDir(dir); err != nil {
		t.Fatal(err)
	}
	return dir
}

// pbPinned: the real agent has pinned the owner's keys.
func pbPinned(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, "owner.json"))
	return err == nil
}

// A full endorsement list is 409 limit, as the other caps are.
func TestPBEndorseLimitStatus(t *testing.T) {
	w := httptest.NewRecorder()
	registryError(w, errors.New("device: endorsement limit"))
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"limit"`) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}
