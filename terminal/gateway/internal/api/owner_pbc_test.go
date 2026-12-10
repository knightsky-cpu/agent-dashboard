package api

import (
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/device"

	"github.com/coder/websocket"
)

// PBc on the hub's routes (docs/briefs/pbc-purpose-signing.md, PBc-go items
// 2 and 5): Approve is the app's device key only, a pass's device-key proof
// is the version 2 unlock message, and a session idle for 15 minutes loses
// its pass. Every key is made for the test.

// signV2 is the app's version 2 message for purpose over C.
func (k appKey) signV2(t *testing.T, purpose string, c []byte) []byte {
	t.Helper()
	h := sha256.Sum256(agentproto.DeviceKeyMessageV2(purpose, origin, c))
	sig, err := ecdsa.SignASN1(rand.Reader, k.private, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

func TestPBCApproveInApp(t *testing.T) {
	w := httptest.NewRecorder()
	registryError(w, device.ErrApproveInApp)
	if w.Code != 403 || w.Body.String() != "{\"error\":\"approve_in_app\"}\n" {
		t.Fatalf("%d %q", w.Code, w.Body.String())
	}
	// Through the route: a browser's passkey proof, fresh step-up and all.
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
	saved := f.cookie
	f.cookie = nil
	key := newAppKey(t)
	f.pairApp(t, key, code)
	var phone string
	for _, d := range f.devices.Devices() {
		if d.DeviceKeys == 1 {
			phone = d.ID
		}
	}
	f.cookie = saved
	f.stepPlain(t, 3)
	st, _ := agentproto.EndorseStatementV2(origin, agentproto.DeviceKeyOwner(key.public()), "lane-2")
	c := sha256.Sum256(st)
	id, cd, ad, sig := assertion(f.seed, c[:], 4)
	proof := map[string]any{"kind": "passkey", "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}
	errorBody(t, f.request(t, "POST", "/api/devices/endorse", map[string]any{"target": phone, "proof": proof}, 403), map[string]any{"error": "approve_in_app"})
	if n := len(f.devices.Owners().Endorsements); n != 0 {
		t.Fatalf("%d endorsements stored", n)
	}
}

// The app-key unlock with a pass is the version 2 unlock message; the
// version 1 assert of C is refused, as is an approve signature.
func TestPBCStepUpKeyPassIsUnlock(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	try := func(sign func(c []byte) []byte, want int) {
		t.Helper()
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		pass, c := f.passFor(t, ch, f.clock().Add(time.Hour))
		f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(sign(c)), "pass": pass}, want)
	}
	try(func(c []byte) []byte { return key.sign(t, "assert", origin, c) }, 403)
	try(func(c []byte) []byte { return key.signV2(t, "approve", c) }, 403)
	if _, ok := f.api.pass(f.cookie.Value); ok {
		t.Fatal("a refused unlock kept a pass")
	}
	try(func(c []byte) []byte { return key.signV2(t, "unlock", c) }, 200)
	stored, ok := f.api.pass(f.cookie.Value)
	if !ok || !agentproto.VerifyOwnerProof(agentproto.PurposeUnlock, origin, agentproto.DeviceKeyOwner(key.public()), stored.proof, []byte(stored.pass)) {
		t.Fatalf("stored %+v", stored)
	}
}

// idleFixture: a stepped-up browser with a pass, and beta enrolled (offline,
// so a ticket that passes the owner check answers 503).
func idleFixture(t *testing.T) (*fixture, func() map[string]any) {
	t.Helper()
	f := setup(t)
	f.enrollAgent(t, "beta", newAgentKey(t))
	f.enroll(t)
	f.step(t, 1)
	return f, func() map[string]any {
		return f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"})
	}
}

func TestPBCIdleLock(t *testing.T) {
	if IdleLock != 15*time.Minute {
		t.Fatalf("IdleLock %v", IdleLock)
	}
	// Just under 15 minutes with no input: the pass stands.
	f, body := idleFixture(t)
	f.advance(IdleLock - time.Millisecond)
	f.stepPlain(t, 2)
	f.request(t, "POST", "/api/ticket", body(), 503)
	// 15 minutes with no input: the pass is dropped, and the next ticket
	// says so once.
	f, body = idleFixture(t)
	f.advance(IdleLock)
	f.stepPlain(t, 2) // the step-up keeps the session's pass, locked
	errorBody(t, f.request(t, "POST", "/api/ticket", body(), 403), map[string]any{"error": "owner_unverified", "expired": true})
	errorBody(t, f.request(t, "POST", "/api/ticket", body(), 403), map[string]any{"error": "owner_unverified"})
	// A new unlock with a pass is the one Touch ID that ends the lock.
	f.step(t, 3)
	f.request(t, "POST", "/api/ticket", body(), 503)
	// Any request is activity: two 14-minute gaps never lock.
	f, body = idleFixture(t)
	f.advance(14 * time.Minute)
	f.request(t, "GET", "/api/me", nil, 200)
	f.advance(14 * time.Minute)
	f.stepPlain(t, 2)
	f.request(t, "POST", "/api/ticket", body(), 503)
	// A session that never had a pass gains nothing from the lock.
	g := setup(t)
	g.enrollAgent(t, "beta", newAgentKey(t))
	g.enroll(t)
	g.stepPlain(t, 1)
	g.advance(IdleLock)
	g.stepPlain(t, 2)
	errorBody(t, g.request(t, "POST", "/api/ticket", g.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 403), map[string]any{"error": "owner_unverified"})
}

// Input to a pane of this hub's own shells is activity too.
func TestPBCIdleLockTerminalInput(t *testing.T) {
	f, body := idleFixture(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	pane, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if err != nil {
		t.Fatal(err)
	}
	defer pane.CloseNow()
	if err := pane.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":2,"cols":3}`)); err != nil {
		t.Fatal(err)
	}
	echo := func(s string) {
		t.Helper()
		if err := pane.Write(ctx, websocket.MessageBinary, []byte(s)); err != nil {
			t.Fatal(err)
		}
		var got []byte
		for len(got) < len(s) {
			kind, part, err := pane.Read(ctx)
			if err != nil || kind != websocket.MessageBinary {
				t.Fatal("echo", err)
			}
			got = append(got, part...)
		}
	}
	echo("a")
	f.advance(14 * time.Minute)
	echo("b") // typed: the hub saw input
	f.advance(14 * time.Minute)
	f.stepPlain(t, 2)
	f.request(t, "POST", "/api/ticket", body(), 503)
}

// Input to an agent machine's pane is activity too.
func TestPBCIdleLockAgentInput(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	f.enroll(t)
	f.step(t, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, a.hello); err != nil {
		t.Fatal(err)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta", "name": "lab-term-1"}, 201)
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	pane, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if err != nil {
		t.Fatal(err)
	}
	defer pane.CloseNow()
	resize := func(rows uint16) {
		t.Helper()
		if err := pane.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":`+string(rune('0'+rows))+`,"cols":3}`)); err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-a.resizes:
			if got[0] != rows {
				t.Fatal("resize", got)
			}
		case <-ctx.Done():
			t.Fatal("resize not forwarded")
		}
	}
	resize(2)
	f.advance(14 * time.Minute)
	resize(3) // input reached the agent: the hub saw it
	f.advance(14 * time.Minute)
	f.stepPlain(t, 2)
	if _, ok := f.api.pass(f.cookie.Value); !ok {
		t.Fatal("the pass was dropped")
	}
	f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)
}
