package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/device"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/webauthn"
	"agentdashboard/terminal/gateway/internal/wsterm"

	"github.com/coder/websocket"
)

// Pass H5a test gaps (docs/hardening-followups.md, lane HA). Each test names
// the review entry it closes.

// pairPasskey pairs a second browser device (passkey seed 2) from the current,
// stepped-up session and returns its ID, its cookie, and the issuer's cookie.
func (f *fixture) pairPasskey(t *testing.T) (string, *http.Cookie, *http.Cookie) {
	t.Helper()
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"]
	issuer := f.cookie
	f.cookie = nil
	grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": code}, 200)["grant"]
	o := f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "register"}, 200)
	ch := decode(t, o["challenge"])
	cd, ao := registration(2, ch)
	out := f.request(t, "POST", "/api/pair/finish", map[string]any{"grant": grant, "label": "lane-2", "challenge": encode(ch), "clientDataJSON": encode(cd), "attestationObject": encode(ao)}, 200)
	paired := f.cookie
	f.cookie = issuer
	return out["device"].(map[string]any)["id"].(string), paired, issuer
}

// browserPairsPhone enrolls a stepped-up browser device, pairs a phone with
// key from it, and returns the browser's cookie; the fixture keeps the phone's.
func (f *fixture) browserPairsPhone(t *testing.T, key appKey) *http.Cookie {
	t.Helper()
	f.enroll(t)
	f.step(t, 1)
	browser := f.cookie
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
	f.cookie = nil
	f.pairApp(t, key, code)
	return browser
}

func errorOf(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var body map[string]string
	if w.Header().Get("Content-Type") != "application/json" || json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body) != 1 {
		t.Fatalf("not contract JSON: %d %q %q", w.Code, w.Header().Get("Content-Type"), w.Body.String())
	}
	return body["error"]
}

// Review 128 F7: /ws rechecks a fresh step-up and that the shell still exists,
// and refuses any query parameter it does not know.
func TestH5SocketRechecks(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	// Minted while fresh, presented after the step-up window closed.
	f.advance(StepWindow - 10*time.Second)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.advance(20 * time.Second)
	if got := f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 403)["error"]; got != "stepup_required" {
		t.Fatal("stale step-up at /ws", got)
	}
	f.step(t, 2)
	// The shell ended after its ticket was minted.
	ticket = f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.names = nil
	if got := f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 404)["error"]; got != "not_found" {
		t.Fatal("ended shell at /ws", got)
	}
	f.names = []string{"lab-term-1"}
	ticket = f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	for _, query := range []string{
		"ticket=" + ticket + "&shell=lab-term-1&extra=1",
		"ticket=" + ticket + "&ticket=" + ticket + "&shell=lab-term-1",
		"ticket=" + ticket + "&shell=lab-term-1&shell=lab-term-1",
		"ticket=" + ticket + "&shell=lab-term-1&machine=a&machine=b",
		"ticket=" + ticket,
		"ticket=" + ticket + "&shell=lab-term-1&%zz",
	} {
		if got := f.request(t, "GET", "/ws?"+query, nil, 400)["error"]; got != "bad_request" {
			t.Fatal(query, got)
		}
	}
	// None of those refusals spent the ticket.
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 426)
}

// Review 128 F7: a ticket is bound to the session that minted it. Another
// session presenting it is refused, and that presentation burns it.
func TestH5CrossSessionTicketRefused(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	_, paired, issuer := f.pairPasskey(t)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	// The paired device unlocks with its own passkey.
	f.cookie = paired
	options := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)
	ch := decode(t, options["challenge"])
	id, cd, ad, sig := assertion(2, ch, 1)
	f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 200)
	if got := f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 403)["error"]; got != "forbidden" {
		t.Fatal("cross-session ticket", got)
	}
	f.cookie = issuer
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 403)
}

// Review 128 F7: adding a passkey needs a fresh step-up before anything else
// is looked at (decoding, the device's passkey count).
func TestH5AddPasskeyFreshnessFirst(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	if got := f.request(t, "POST", "/api/passkeys/add", map[string]any{"challenge": "A+", "clientDataJSON": "AA", "attestationObject": "AA"}, 403)["error"]; got != "stepup_required" {
		t.Fatal("stale add with bad input", got)
	}
	f.step(t, 1)
	o := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "register"}, 200)
	ch := decode(t, o["challenge"])
	cd, ao := registration(3, ch)
	f.request(t, "POST", "/api/passkeys/add", map[string]any{"challenge": encode(ch), "clientDataJSON": encode(cd), "attestationObject": encode(ao)}, 204)
	f.advance(StepWindow + time.Millisecond)
	if got := f.request(t, "POST", "/api/passkeys/add", map[string]any{"challenge": "AA", "clientDataJSON": "AA", "attestationObject": "AA"}, 403)["error"]; got != "stepup_required" {
		t.Fatal("stale add at the passkey cap", got)
	}
}

// Review 128 F7: a session's tickets are forgotten when the session ends.
func TestH5TicketsDroppedWhenSessionEnds(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)
	f.api.mu.Lock()
	before := len(f.api.tickets)
	f.api.mu.Unlock()
	f.step(t, 2) // rotation ends the old session
	f.api.mu.Lock()
	after := len(f.api.tickets)
	f.api.mu.Unlock()
	if before != 2 || after != 0 {
		t.Fatal("tickets kept after the session ended", before, after)
	}
}

// Review 128 F7: binary values must be canonical unpadded base64url. A line
// break (which the decoder skips) or an empty value is refused as 400.
func TestH5CanonicalBase64URL(t *testing.T) {
	f := setup(t)
	for _, bad := range []string{"AA\nAA", "AAAA\r", "", "AA==", "AB", "A+", "A/"} {
		w := f.raw(t, "POST", "/api/pair/finish-key", map[string]any{"grant": "x", "label": "lane-phone", "challenge": bad, "publicKey": "AA", "signature": "AA"})
		if w.Code != 400 || errorOf(t, w) != "bad_request" {
			t.Fatalf("%q: %d %s", bad, w.Code, w.Body.String())
		}
	}
	if b, err := bin("AAAA"); err != nil || len(b) != 3 {
		t.Fatal("canonical value refused", err)
	}
}

// Review 128 F7: GET /api/devices lists live devices only.
func TestH5DevicesListHidesRevoked(t *testing.T) {
	f := setup(t)
	self := f.enroll(t)
	f.step(t, 1)
	other, _, _ := f.pairPasskey(t)
	list := f.request(t, "GET", "/api/devices", nil, 200)["devices"].([]any)
	if len(list) != 2 {
		t.Fatal("before revoke", list)
	}
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": other}, 204)
	list = f.request(t, "GET", "/api/devices", nil, 200)["devices"].([]any)
	if len(list) != 1 || list[0].(map[string]any)["id"] != self {
		t.Fatal("revoked device listed", list)
	}
	// Review 128 F11: the registry's counts see the revocation.
	if n := f.devices.Counts(); n.Devices != 1 || n.Revoked != 1 || n.Killed {
		t.Fatal("counts after revoke", n)
	}
}

// Review 128 F7: a body with a field the contract does not name is refused.
func TestH5UnknownJSONFieldRefused(t *testing.T) {
	f := setup(t)
	code, err := f.table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	if got := f.request(t, "POST", "/api/enroll/begin", map[string]any{"code": code, "extra": 1}, 400)["error"]; got != "bad_request" {
		t.Fatal(got)
	}
	// The refusal did not use up the code.
	f.request(t, "POST", "/api/enroll/begin", map[string]any{"code": code}, 200)
}

// Review 128 F7: every session route is activity. Using the API keeps a
// session alive past the idle limit counted from its creation.
func TestH5HTTPRoutesRefreshIdle(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	for range 3 {
		f.advance(40 * time.Minute) // the fixture's idle limit is one hour
		f.request(t, "GET", "/api/me", nil, 200)
	}
	f.advance(time.Hour)
	f.request(t, "GET", "/api/me", nil, 401)
}

// Review 128 F10 (API level; the shells package's own unit tests are lane HT's):
// a duplicate create is the limit, ending a missing shell is not found, and
// the socket attaches to the exact session name.
func TestH5ShellRouteEdges(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{"name": "lab-term-a"}, 201)
	calls := len(f.commands)
	if got := f.request(t, "POST", "/api/shells", map[string]any{"name": "lab-term-a"}, 409)["error"]; got != "limit" {
		t.Fatal("duplicate create", got)
	}
	for _, c := range f.commands[calls:] {
		if c[1] == "new-session" {
			t.Fatal("duplicate create reached tmux")
		}
	}
	if got := f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-b"}, 404)["error"]; got != "not_found" {
		t.Fatal("end missing", got)
	}
	argv, err := f.api.config.Shells.Attach("lab-term-a")
	if err != nil || strings.Join(argv, " ") != "/fake/tmux attach-session -t =lab-term-a" {
		t.Fatal("attach argv", argv, err)
	}
	if _, err := f.api.config.Shells.Attach("lab-term-a:1"); err == nil {
		t.Fatal("attach to a window target")
	}
}

// Review 133 R133-2: the bridge's refusals and the gate's 400, 413 and 415 reach
// the page as contract JSON too.
func TestH5MoreRefusalsAreContractJSON(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	socket := func(origin string) *httptest.ResponseRecorder {
		ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
		r := httptest.NewRequest("GET", "https://alpha.invalid/ws?ticket="+ticket+"&shell=lab-term-1", nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		r.AddCookie(f.cookie)
		w := httptest.NewRecorder()
		f.api.ServeHTTP(w, r)
		return w
	}
	post := func(body string, ctype []string, cookies ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "https://alpha.invalid/api/enroll/begin", strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header["Content-Type"] = ctype
		for _, c := range cookies {
			r.Header.Add("Cookie", c)
		}
		w := httptest.NewRecorder()
		f.api.ServeHTTP(w, r)
		return w
	}
	cases := []struct {
		name   string
		w      *httptest.ResponseRecorder
		status int
		code   string
	}{
		{"bridge: no origin", socket(""), 403, "forbidden"},
		{"bridge: no upgrade", socket(origin), 426, "bad_request"},
		{"gate: duplicate cookie", post(`{"code":"x"}`, []string{"application/json"}, "a=1; a=2"), 400, "bad_request"},
		{"gate: body too large", post(`{"code":"`+strings.Repeat("x", 32768)+`"}`, []string{"application/json"}), 413, "bad_request"},
		{"gate: not JSON", post(`{"code":"x"}`, []string{"text/plain"}), 415, "bad_request"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := f.api.config.Bridge.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	cases = append(cases, struct {
		name   string
		w      *httptest.ResponseRecorder
		status int
		code   string
	}{"bridge: shutting down", socket(origin), 503, "unavailable"})
	for _, c := range cases {
		if c.w.Code != c.status || errorOf(t, c.w) != c.code {
			t.Fatalf("%s: %d %q", c.name, c.w.Code, c.w.Body.String())
		}
	}
	// The bridge's 409 (a terminal attached twice) has its own code.
	w := httptest.NewRecorder()
	http.Error(&jsonErrors{ResponseWriter: w}, "terminal already attached", http.StatusConflict)
	if w.Code != 409 || errorOf(t, w) != "limit" {
		t.Fatal("409", w.Code, w.Body.String())
	}
}

// Review 133 R133-3: only client input is activity. A resize and a write touch
// the session; reading the terminal's output never does.
func TestH5OnlyInputTouchesTheSession(t *testing.T) {
	var touches int
	echo := newEcho()
	defer echo.Close()
	l := newLazy(context.Background(), nil, func(context.Context, []string, term.Options) (wsterm.Terminal, error) { return echo, nil })
	l.touch = func() bool { touches++; return true }
	if err := l.Resize(24, 80); err != nil || touches != 1 {
		t.Fatal("resize", touches, err)
	}
	go func() { _, _ = echo.Write([]byte("out")) }()
	if n, err := l.Read(make([]byte, 8)); err != nil || n != 3 || touches != 1 {
		t.Fatal("output touched the session", n, touches, err)
	}
	go func() { _, _ = echo.r.Read(make([]byte, 8)) }()
	if _, err := l.Write([]byte("in")); err != nil || touches != 2 {
		t.Fatal("input", touches, err)
	}
	if err := l.Resize(30, 90); err != nil || touches != 3 {
		t.Fatal("later resize", touches, err)
	}
}

// Review 133 R133-5: a gate refusal is audited as one gate_rejected event with
// its reason.
func TestH5GateRefusalAuditEvent(t *testing.T) {
	f := setup(t)
	for _, c := range []struct {
		reason string
		build  func() *http.Request
	}{
		{"host", func() *http.Request {
			r := httptest.NewRequest("GET", origin+"/api/me", nil)
			r.Host = "evil.invalid"
			return r
		}},
		{"origin", func() *http.Request {
			r := httptest.NewRequest("POST", origin+"/api/enroll/begin", strings.NewReader(`{"code":"x"}`))
			r.Header.Set("Origin", "https://evil.invalid")
			r.Header.Set("Content-Type", "application/json")
			return r
		}},
	} {
		f.audit.Reset()
		f.api.ServeHTTP(httptest.NewRecorder(), c.build())
		var events []struct{ Kind, Reason string }
		for _, line := range strings.Split(strings.TrimSpace(f.audit.String()), "\n") {
			var e struct{ Kind, Reason string }
			if err := json.Unmarshal([]byte(line), &e); err != nil {
				t.Fatal(err, line)
			}
			events = append(events, e)
		}
		if len(events) != 1 || events[0].Kind != "gate_rejected" || events[0].Reason != c.reason {
			t.Fatalf("%s: %v", c.reason, events)
		}
	}
}

// Review 140 F1: the app-key unlock takes an assert proof for this origin only.
func TestH5StepupKeyNeedsAssertProofForThisOrigin(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	for _, c := range []struct{ ceremony, origin string }{{"register", origin}, {"assert", "https://evil.invalid"}, {"assert", "https://alpha.invalid:8443"}} {
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		before := f.cookie.Value
		f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, c.ceremony, c.origin, ch))}, 403)
		if f.cookie.Value != before {
			t.Fatal("refused unlock rotated the session")
		}
		if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != false {
			t.Fatal("unlocked by", c)
		}
	}
}

// Review 140 F2: every binary field of the app-key routes is checked as
// canonical base64url before the registry sees it.
func TestH5AppKeyRoutesCheckEveryField(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	f.pairApp(t, key, f.mintCode(t))
	good := map[string]any{"challenge": "AA", "publicKey": encode(key.public()), "signature": "AA"}
	for _, field := range []string{"challenge", "publicKey", "signature"} {
		for _, route := range []string{"/api/stepup/key", "/api/pair/finish-key", "/api/signin/key"} {
			body := map[string]any{}
			for k, v := range good {
				body[k] = v
			}
			if route == "/api/pair/finish-key" {
				body["grant"], body["label"] = "x", "lane-phone"
			}
			body[field] = "A+"
			if got := f.request(t, "POST", route, body, 400)["error"]; got != "bad_request" {
				t.Fatal(route, field, got)
			}
		}
	}
	for _, field := range []string{"challenge", "credentialId", "clientDataJSON", "authenticatorData", "signature"} {
		for _, route := range []string{"/api/stepup/finish", "/api/signin/passkey"} {
			body := map[string]any{"challenge": "AA", "credentialId": "AA", "clientDataJSON": "AA", "authenticatorData": "AA", "signature": "AA"}
			body[field] = "A+"
			if got := f.request(t, "POST", route, body, 400)["error"]; got != "bad_request" {
				t.Fatal(route, field, got)
			}
		}
	}
	for _, field := range []string{"challenge", "clientDataJSON", "attestationObject"} {
		for _, route := range []string{"/api/enroll/finish", "/api/pair/finish"} {
			body := map[string]any{"grant": "x", "label": "lane-3", "challenge": "AA", "clientDataJSON": "AA", "attestationObject": "AA"}
			body[field] = "A+"
			if got := f.request(t, "POST", route, body, 400)["error"]; got != "bad_request" {
				t.Fatal(route, field, got)
			}
		}
	}
}

// Review 140 F3: an app-key unlock ends the old session, reports the exact end
// of the step-up window, and leaves the paired device signed in.
func TestH5AppKeyUnlockDetails(t *testing.T) {
	f := setup(t)
	key := newAppKey(t)
	paired := f.pairApp(t, key, f.mintCode(t))["device"].(map[string]any)["id"]
	f.advance(time.Minute)
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	old := f.cookie.Value
	got := f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 200)
	if got["stepUpUntil"] != float64(f.clock().Add(StepWindow).UnixMilli()) {
		t.Fatal("stepUpUntil", got)
	}
	if f.table.Allowed(old) {
		t.Fatal("the old session survived the unlock")
	}
	me := f.request(t, "GET", "/api/me", nil, 200)
	if me["device"].(map[string]any)["id"] != paired || me["stepUpFresh"] != true || me["stepUpUntil"] != got["stepUpUntil"] {
		t.Fatal("me after unlock", me, paired)
	}
}

// Review 140 F4: no proof unlocks what it was not made for: a passkey
// challenge, a sign-in challenge or a pairing grant's challenge; a replayed
// proof; another device's key; and a key that is already on a device.
func TestH5AppKeyAuthorityAndReplay(t *testing.T) {
	t.Run("other challenges", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		browser := f.browserPairsPhone(t, key)
		phone := f.cookie
		unlock := func(ch []byte) {
			f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403)
		}
		unlock(decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"]))
		unlock(decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "register"}, 200)["challenge"]))
		unlock(decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"]))
		// The browser's own app-key challenge belongs to its session.
		f.cookie = browser
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		f.cookie = phone
		unlock(ch)
		// A pairing grant's app-key challenge belongs to the grant.
		f.cookie = browser
		code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"]
		f.cookie = nil
		grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": code}, 200)["grant"]
		ch = decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "devicekey"}, 200)["challenge"])
		f.cookie = phone
		unlock(ch)
		if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != false {
			t.Fatal("unlocked by another ceremony's challenge")
		}
	})
	t.Run("replay", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		f.pairApp(t, key, f.mintCode(t))
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		body := map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}
		f.request(t, "POST", "/api/stepup/key", body, 200)
		f.request(t, "POST", "/api/stepup/key", body, 403)
		f.cookie = nil
		f.request(t, "POST", "/api/signin/key", body, 403)
	})
	t.Run("another device's key", func(t *testing.T) {
		f := setup(t)
		first, second := newAppKey(t), newAppKey(t)
		browser := f.browserPairsPhone(t, first)
		firstPhone := f.cookie
		f.cookie = browser
		code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
		f.cookie = nil
		f.pairApp(t, second, code)
		f.cookie = firstPhone
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		f.request(t, "POST", "/api/stepup/key", map[string]any{"challenge": encode(ch), "publicKey": encode(second.public()), "signature": encode(second.sign(t, "assert", origin, ch))}, 403)
		if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != false {
			t.Fatal("unlocked with another device's key")
		}
	})
	t.Run("duplicate key", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		browser := f.browserPairsPhone(t, key)
		f.cookie = browser
		code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"]
		f.cookie = nil
		grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": code}, 200)["grant"].(string)
		ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "devicekey"}, 200)["challenge"])
		f.request(t, "POST", "/api/pair/finish-key", map[string]any{"grant": grant, "label": "lane-phone", "challenge": encode(ch),
			"publicKey": encode(key.public()), "signature": encode(key.sign(t, "register", origin, ch))}, 403)
		if f.cookie != nil || f.devices.Counts().Devices != 2 {
			t.Fatal("a key already on a device paired again", f.devices.Counts())
		}
	})
}

// Review 140 F5: every route answers a method it does not take with 405 and
// contract JSON, and every session route answers 401 without a session.
func TestH5RouteMatrices(t *testing.T) {
	f := setup(t)
	for path, methods := range f.api.routes {
		for _, method := range []string{"GET", "POST", "PUT", "DELETE", "PATCH"} {
			allowed := false
			for _, m := range methods {
				allowed = allowed || m == method
			}
			if allowed {
				continue
			}
			var body any
			if method != "GET" {
				body = map[string]any{}
			}
			if got := f.request(t, method, path, body, 405)["error"]; got != "bad_request" {
				t.Fatal(method, path, got)
			}
		}
	}
	for _, c := range []struct{ method, path string }{
		{"POST", "/api/stepup/key"}, {"GET", "/api/machines"}, {"POST", "/api/challenge"}, {"POST", "/api/pair/mint"},
		{"GET", "/api/me"}, {"GET", "/api/devices"}, {"POST", "/api/devices/revoke"}, {"GET", "/api/shells"}, {"POST", "/api/shells"},
		{"POST", "/api/shells/end"}, {"POST", "/api/ticket"}, {"POST", "/api/stepup/finish"}, {"POST", "/api/passkeys/add"},
	} {
		var body any
		if c.method == "POST" {
			body = map[string]any{"challenge": "AA", "publicKey": "AA", "signature": "AA"}
			if c.path != "/api/stepup/key" {
				body = map[string]any{}
			}
		}
		if got := f.request(t, c.method, c.path, body, 401)["error"]; got != "unauthorized" {
			t.Fatal(c, got)
		}
	}
	if got := f.request(t, "GET", "/ws?ticket=x&shell=lab-term-1", nil, 401)["error"]; got != "unauthorized" {
		t.Fatal("/ws", got)
	}
}

// Reviews 142 F7 and 144 M1 (API parts): sign-in refusals. A sign-in proof is
// single use, takes only its own ceremony's challenge, and never signs in a
// revoked device.
func TestH5SignInRefusals(t *testing.T) {
	t.Run("challenge kinds and single use", func(t *testing.T) {
		f := setup(t)
		key := newAppKey(t)
		f.pairApp(t, key, f.mintCode(t))
		session := f.cookie
		signin := func(ch []byte, want int) {
			f.cookie = nil
			f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, want)
		}
		// A session's own app-key challenge is not a sign-in challenge.
		f.cookie = session
		signin(decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"]), 403)
		// A passkey sign-in challenge is not an app-key one.
		signin(decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"]), 403)
		ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		signin(ch, 200)
		signin(ch, 403)
		// An app-key sign-in challenge is not a passkey one.
		ch = decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		f.seed = 1
		id, cd, ad, sig := assertion(1, ch, 9)
		f.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403)
	})
	t.Run("revoked devices", func(t *testing.T) {
		f := setup(t)
		f.enroll(t)
		f.step(t, 1)
		key := newAppKey(t)
		code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
		browser := f.cookie
		f.cookie = nil
		phone := f.pairApp(t, key, code)["device"].(map[string]any)["id"]
		f.cookie = browser
		f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": phone}, 204)
		f.cookie = nil
		ch := decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
		f.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403)
		// The browser revokes itself; its passkey no longer signs in.
		f.cookie = browser
		self := f.request(t, "GET", "/api/me", nil, 200)["device"].(map[string]any)["id"]
		f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": self}, 204)
		f.cookie = nil
		ch = decode(t, f.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
		id, cd, ad, sig := assertion(1, ch, 5)
		f.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403)
		if f.cookie != nil {
			t.Fatal("a refused sign-in set a cookie")
		}
	})
}

// setupSaved is setup with the registry's durable state: saved is an earlier
// run's state (nil for none) and every save is captured.
func setupSaved(t *testing.T, saved []byte, out *[]byte) *fixture {
	t.Helper()
	return setupCustom(t, saved, out, nil)
}

// setupCustom builds the API as setup does. A non-nil gate replaces the
// session table as the bridge's gate, with no OnEnd wiring: the bridge then
// sees a session as live after the table has ended it (the R133-1 window).
func setupCustom(t *testing.T, saved []byte, out *[]byte, gate wsterm.Gate) *fixture {
	t.Helper()
	f := &fixture{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), seed: 1}
	log, err := audit.New(&f.audit, f.clock, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.table, err = session.New(session.Config{AbsoluteTTL: 24 * time.Hour, IdleTTL: time.Hour, TicketTTL: 30 * time.Second, BootstrapTTL: 10 * time.Minute, BootstrapAttempts: 3, Now: f.clock, AfterFunc: func(time.Duration, func()) session.Timer { return inertTimer{} }, Audit: log})
	if err != nil {
		t.Fatal(err)
	}
	f.devices, err = device.New(device.Config{Sessions: f.table, Now: f.clock, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Audit: log,
		Saved: saved, Save: func(b []byte) error {
			if out != nil {
				*out = bytes.Clone(b)
			}
			return nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	var bridge *wsterm.Bridge
	if gate == nil {
		bridge, _ = wsterm.New(origin, f.table)
		f.table.OnEnd(bridge.End)
	} else {
		bridge, _ = wsterm.New(origin, gate)
	}
	manager, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		if a[1] == "list-sessions" {
			return []byte("0 $1 id-of-lab-term-1 $1 lab-term-1\n"), nil
		}
		return nil, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	f.api, err = New(Config{Host: "alpha.invalid", Machine: "alpha", Sessions: f.table, Devices: f.devices, Bridge: bridge, Shells: manager, Now: f.clock, Audit: log})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = f.api.Close(ctx)
	})
	return f
}

// Reviews 142 F8 and 144 M2 (API parts): devices survive a restart through the
// API, sessions do not, and a revocation stays in force.
func TestH5DevicesSurviveRestartSessionsDoNot(t *testing.T) {
	var saved []byte
	f := setupSaved(t, nil, &saved)
	f.enroll(t)
	f.step(t, 1)
	key := newAppKey(t)
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)["code"].(string)
	browser := f.cookie
	f.cookie = nil
	phone := f.pairApp(t, key, code)["device"].(map[string]any)["id"].(string)
	oldPhone := f.cookie
	f.cookie = browser
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": phone}, 204)
	if saved == nil {
		t.Fatal("nothing saved")
	}
	g := setupSaved(t, saved, &saved)
	for _, c := range []*http.Cookie{browser, oldPhone} {
		g.cookie = c
		g.request(t, "GET", "/api/me", nil, 401)
	}
	g.cookie = nil
	ch := decode(t, g.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	id, cd, ad, sig := assertion(1, ch, 2)
	g.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 200)
	me := g.request(t, "GET", "/api/me", nil, 200)
	if me["stepUpFresh"] != true || me["device"].(map[string]any)["label"] != "lane-1" {
		t.Fatal("restored sign-in", me)
	}
	list := g.request(t, "GET", "/api/devices", nil, 200)["devices"].([]any)
	if len(list) != 1 {
		t.Fatal("revoked device came back", list)
	}
	g.cookie = nil
	ch = decode(t, g.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "devicekey"}, 200)["challenge"])
	g.request(t, "POST", "/api/signin/key", map[string]any{"challenge": encode(ch), "publicKey": encode(key.public()), "signature": encode(key.sign(t, "assert", origin, ch))}, 403)
	// The sign count was saved: an old count is refused after the restart.
	ch = decode(t, g.request(t, "POST", "/api/signin/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	id, cd, ad, sig = assertion(1, ch, 2)
	g.request(t, "POST", "/api/signin/passkey", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403)
}

// Review 128 F7: a ticket presented with the wrong shell or by another session
// is burned in the session table too, so it no longer holds a place under the
// four-ticket cap.
func TestH5RefusedPresentationsFreeTicketPlaces(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.names = []string{"lab-term-1", "lab-term-2"}
	for range 3 {
		var tickets []string
		for range 4 {
			tickets = append(tickets, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string))
		}
		f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 409)
		for _, ticket := range tickets {
			f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-2", nil, 403)
		}
	}
}

type openGate struct{}

func (openGate) Allowed(string) bool { return true }

// recorder is a terminal that keeps its input and never echoes.
type recorder struct {
	mu    sync.Mutex
	input []byte
	done  chan struct{}
	once  sync.Once
}

func (r *recorder) Read([]byte) (int, error) { <-r.done; return 0, io.EOF }
func (r *recorder) Write(b []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.input = append(r.input, b...)
	return len(b), nil
}
func (r *recorder) Resize(uint16, uint16) error { return nil }
func (r *recorder) Close() error                { r.once.Do(func() { close(r.done) }); return nil }
func (r *recorder) got() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return string(r.input)
}

// Review 133 R133-1, end to end: when the bridge's own check has passed but the
// session ended before the write (here the bridge's gate always passes), the
// socket's Touch refuses the input: no byte reaches the shell and the stream ends.
func TestH5SocketRefusesInputAfterSessionEnds(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener; lead must run the R133-1 socket check")
	}
	if err != nil {
		t.Fatal(err)
	}
	f := setupCustom(t, nil, nil, openGate{})
	shell := &recorder{done: make(chan struct{})}
	f.api.config.Start = func(context.Context, []string, term.Options) (wsterm.Terminal, error) { return shell, nil }
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
	server.Start()
	defer server.Close()
	f.server = server
	f.enroll(t)
	f.step(t, 1)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return http.DefaultTransport.RoundTrip(r)
	})
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws?ticket="+ticket+"&shell=lab-term-1", &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("live")); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for shell.got() != "live" && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if shell.got() != "live" {
		t.Fatal("input while live", shell.got())
	}
	f.advance(2 * time.Hour) // past the idle limit: the table ends the session on its next look
	_ = c.Write(ctx, websocket.MessageBinary, []byte("late"))
	_, _, err = c.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusGoingAway {
		t.Fatal("stream not ended", err)
	}
	if shell.got() != "live" {
		t.Fatalf("input after the session ended reached the shell: %q", shell.got())
	}
}
