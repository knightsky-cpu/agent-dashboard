package api

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/device"
	"agentdashboard/terminal/gateway/internal/gate"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/webauthn"
	"agentdashboard/terminal/gateway/internal/wsterm"
)

type inertTimer struct{}

func (inertTimer) Stop() bool { return true }

type fixture struct {
	server   *httptest.Server
	api      *API
	table    *session.Table
	devices  *device.Registry
	now      time.Time
	clockMu  sync.Mutex
	cookie   *http.Cookie
	seed     byte
	audit    bytes.Buffer
	commands [][]string
	names    []string
	// DS1: the registry's saves fail while failSave is set; saves counts them.
	failSave atomic.Bool
	saves    atomic.Int32
	// PB: the page's session key, which every step-up's pass names.
	sessionKey *ecdsa.PrivateKey
}

// clock and advance guard now for tests whose server goroutines read it.
func (f *fixture) clock() time.Time {
	f.clockMu.Lock()
	defer f.clockMu.Unlock()
	return f.now
}
func (f *fixture) advance(d time.Duration) {
	f.clockMu.Lock()
	defer f.clockMu.Unlock()
	f.now = f.now.Add(d)
}

func setup(t *testing.T) *fixture {
	t.Helper()
	return setupWeb(t, "")
}

func setupWeb(t *testing.T, web string) *fixture {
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
		Save: func([]byte) error {
			f.saves.Add(1)
			if f.failSave.Load() {
				return errors.New("disk full")
			}
			return nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	bridge, _ := wsterm.New(origin, f.table)
	f.table.OnEnd(bridge.End)
	manager, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, a []string, _ string) ([]byte, error) {
		f.commands = append(f.commands, append([]string(nil), a...))
		// FT2c's tmux (fake_ft2c_test.go): ids and session ids fixed per name.
		out, names := namesTmux(a, f.names)
		f.names = names
		return out, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	f.api, err = New(Config{Host: "alpha.invalid", Machine: "alpha", Web: web, Sessions: f.table, Devices: f.devices, Bridge: bridge, Shells: manager, Now: f.clock, Start: func(context.Context, []string, term.Options) (wsterm.Terminal, error) { return newEcho(), nil }, Audit: log})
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
func (f *fixture) request(t *testing.T, method, path string, body any, want int) map[string]any {
	t.Helper()
	var data []byte
	if body != nil {
		data, _ = json.Marshal(body)
	}
	r := httptest.NewRequest(method, origin+path, bytes.NewReader(data))
	r.Header.Set("Origin", origin)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if f.cookie != nil {
		r.AddCookie(f.cookie)
	}
	w := httptest.NewRecorder()
	if f.server == nil {
		f.api.ServeHTTP(w, r)
	} else {
		r.RequestURI = ""
		r.URL.Scheme = "http"
		r.URL.Host = strings.TrimPrefix(f.server.URL, "http://")
		response, err := f.server.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		w.Code = response.StatusCode
		for k, v := range response.Header {
			w.Header()[k] = v
		}
		_, _ = io.Copy(w.Body, response.Body)
	}
	if w.Code != want {
		t.Fatalf("%s %s status=%d want=%d body=%s", method, path, w.Code, want, w.Body.String())
	}
	if cookies := w.Result().Cookies(); len(cookies) > 0 {
		f.cookie = cookies[0]
		if !f.cookie.Secure || !f.cookie.HttpOnly || f.cookie.Path != "/" || f.cookie.Domain != "" || f.cookie.SameSite != http.SameSiteStrictMode {
			t.Fatal("unsafe cookie")
		}
	}
	out := map[string]any{}
	if w.Body.Len() > 0 && w.Header().Get("Content-Type") == "application/json" {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
	}
	return out
}
func decode(t *testing.T, s any) []byte {
	t.Helper()
	b, e := base64.RawURLEncoding.DecodeString(s.(string))
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func (f *fixture) enroll(t *testing.T) string {
	code, err := f.table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	grant := f.request(t, "POST", "/api/enroll/begin", map[string]any{"code": code}, 200)["grant"].(string)
	options := f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "register"}, 200)
	ch := decode(t, options["challenge"])
	cd, ao := registration(f.seed, ch)
	out := f.request(t, "POST", "/api/enroll/finish", map[string]any{"grant": grant, "label": "lane-1", "challenge": encode(ch), "clientDataJSON": encode(cd), "attestationObject": encode(ao)}, 200)
	return out["device"].(map[string]any)["id"].(string)
}
func (f *fixture) step(t *testing.T, count uint32) {
	options := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)
	ids := options["allowCredentials"].([]any)
	if len(ids) != 1 || ids[0].(map[string]any)["id"] != encode(bytes.Repeat([]byte{f.seed}, 16)) {
		t.Fatal("allowCredentials")
	}
	ch := decode(t, options["challenge"])
	// PB: the step-up mints a pass, as the page does at every unlock.
	pass, c := f.passFor(t, ch, f.clock().Add(12*time.Hour))
	id, cd, ad, sig := assertion(f.seed, c, count)
	old := f.cookie.Value
	out := f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig), "pass": pass}, 200)
	if f.cookie.Value == old || f.table.Allowed(old) || out["stepUpUntil"] != float64(f.now.Add(5*time.Minute).UnixMilli()) {
		t.Fatal("step-up rotation")
	}
}
func TestEnrollmentStepupShellTicket(t *testing.T) {
	f := setup(t)
	id := f.enroll(t)
	me := f.request(t, "GET", "/api/me", nil, 200)
	if me["device"].(map[string]any)["id"] != id || me["stepUpFresh"] != false || me["stepUpUntil"] != nil || me["machine"] != "alpha" {
		t.Fatal("me", me)
	}
	f.step(t, 1)
	if f.request(t, "GET", "/api/me", nil, 200)["stepUpFresh"] != true {
		t.Fatal("fresh me")
	}
	if name := f.request(t, "POST", "/api/shells", map[string]any{}, 201)["name"]; name != "lab-term-1" {
		t.Fatal(name)
	}
	list := f.request(t, "GET", "/api/shells", nil, 200)
	if list["machine"] != "alpha" || list["max"] != float64(8) || len(list["shells"].([]any)) != 1 {
		t.Fatal("shell list")
	}
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)
	if len(decode(t, ticket["ticket"])) != 32 || ticket["expiresAt"] != float64(f.now.Add(30*time.Second).UnixMilli()) {
		t.Fatal("ticket")
	}
	// No upgrade; the rejected handshake must close the caller-owned lazy PTY.
	path := "/ws?ticket=" + ticket["ticket"].(string) + "&shell=lab-term-1"
	f.request(t, "GET", path, nil, 426)
	f.request(t, "GET", path, nil, 403)
	devices := f.request(t, "GET", "/api/devices", nil, 200)["devices"].([]any)
	if len(devices) != 1 || devices[0].(map[string]any)["self"] != true {
		t.Fatal("device list")
	}
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1"}, 204)
	if len(f.names) != 0 {
		t.Fatal("end shell")
	}
	for _, secret := range []string{f.cookie.Value, ticket["ticket"].(string), encode(bytes.Repeat([]byte{1}, 16))} {
		if strings.Contains(f.audit.String(), secret) {
			t.Fatal("secret in audit")
		}
	}
}
func TestChallengeRegistrationOptions(t *testing.T) {
	f := setup(t)
	var handles []string
	for range 2 {
		code, _ := f.table.NewBootstrap()
		g := f.request(t, "POST", "/api/enroll/begin", map[string]any{"code": code}, 200)["grant"]
		o := f.request(t, "POST", "/api/challenge", map[string]any{"grant": g, "ceremony": "register"}, 200)
		if o["rpId"] != "alpha.invalid" || o["timeoutMs"] != float64(60000) || o["userVerification"] != "required" || o["attestation"] != "none" {
			t.Fatal("register options", o)
		}
		rp := o["rp"].(map[string]any)
		u := o["user"].(map[string]any)
		a := o["pubKeyCredParams"].([]any)
		if rp["id"] != "alpha.invalid" || rp["name"] != "Lab terminal" || len(decode(t, u["id"])) != 16 || !strings.HasPrefix(u["name"].(string), "lab-terminal · ") || len(a) != 1 || a[0].(map[string]any)["alg"] != float64(-7) {
			t.Fatal("registration identity")
		}
		handles = append(handles, u["id"].(string))
	}
	if handles[0] == handles[1] {
		t.Fatal("registration handle reused")
	}
}
func TestRouteRefusals(t *testing.T) {
	f := setup(t)
	for _, route := range []string{"/api/me", "/api/devices", "/api/shells", "/ws?ticket=x&shell=lab-term-1"} {
		if f.request(t, "GET", route, nil, 401)["error"] != "unauthorized" {
			t.Fatal("session error")
		}
	}
	for _, route := range []string{"/api/challenge", "/api/stepup/finish", "/api/passkeys/add", "/api/devices/revoke", "/api/shells", "/api/shells/end", "/api/ticket", "/api/pair/mint"} {
		f.request(t, "POST", route, map[string]any{}, 401)
	}
	f.request(t, "POST", "/api/enroll/begin", map[string]any{"code": "wrong"}, 403)
	f.request(t, "POST", "/api/enroll/finish", map[string]any{"grant": "wrong", "challenge": "YQ", "clientDataJSON": "YQ", "attestationObject": "YQ"}, 403)
	f.request(t, "POST", "/api/challenge", map[string]any{"grant": "wrong", "ceremony": "register"}, 403)
	id := f.enroll(t)
	for _, route := range []string{"/api/shells", "/api/shells/end", "/api/ticket", "/api/pair/mint"} {
		if f.request(t, "POST", route, map[string]any{}, 403)["error"] != "stepup_required" {
			t.Fatal("freshness error")
		}
	}
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{"name": "unmanaged"}, 400)
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-missing"}, 404)
	for range 8 {
		f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	}
	f.request(t, "POST", "/api/shells", map[string]any{}, 409)
	f.now = f.now.Add(5*time.Minute + time.Millisecond)
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 403)
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": id}, 204)
	f.request(t, "GET", "/api/me", nil, 401)
}
func TestKilledEveryRoute(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.devices.Kill()
	for path, methods := range f.api.routes {
		for _, method := range methods {
			var body any
			if method == "POST" {
				body = map[string]any{}
			}
			if f.request(t, method, path, body, 503)["error"] != "killed" {
				t.Fatal("kill error", path)
			}
		}
	}
	f.devices.ClearKill()
	f.request(t, "GET", "/api/me", nil, 401)
}
func TestPairingAndPasskeyAddition(t *testing.T) {
	f := setup(t)
	issuer := f.enroll(t)
	f.step(t, 1)
	code := f.request(t, "POST", "/api/pair/mint", map[string]any{}, 200)
	if code["expiresAt"] != float64(f.now.Add(2*time.Minute).UnixMilli()) {
		t.Fatal("pair expiry")
	}
	issuerCookie := f.cookie
	f.cookie = nil
	grant := f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": code["code"]}, 200)["grant"]
	f.request(t, "POST", "/api/pair/redeem", map[string]any{"code": code["code"]}, 403)
	o := f.request(t, "POST", "/api/challenge", map[string]any{"grant": grant, "ceremony": "register"}, 200)
	ch := decode(t, o["challenge"])
	cd, ao := registration(2, ch)
	result := f.request(t, "POST", "/api/pair/finish", map[string]any{"grant": grant, "label": "lane-2", "challenge": encode(ch), "clientDataJSON": encode(cd), "attestationObject": encode(ao)}, 200)
	target := result["device"].(map[string]any)["id"].(string)
	if target == issuer {
		t.Fatal("pair reused identity")
	}
	f.cookie = issuerCookie
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": target}, 204)
	o = f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "register"}, 200)
	ch = decode(t, o["challenge"])
	cd, ao = registration(3, ch)
	f.request(t, "POST", "/api/passkeys/add", map[string]any{"challenge": encode(ch), "clientDataJSON": encode(cd), "attestationObject": encode(ao)}, 204)
	o = f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "register"}, 200)
	ch = decode(t, o["challenge"])
	cd, ao = registration(4, ch)
	f.request(t, "POST", "/api/passkeys/add", map[string]any{"challenge": encode(ch), "clientDataJSON": encode(cd), "attestationObject": encode(ao)}, 409)
}
func TestTicketBoundToShell(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.names = []string{"lab-term-1", "lab-term-2"}
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-2", nil, 403)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 403)
}

// Blocking reads let the bridge wait for the first resize and test-owned bytes.
type echo struct {
	r    *io.PipeReader
	w    *io.PipeWriter
	once sync.Once
}

func newEcho() *echo                        { r, w := io.Pipe(); return &echo{r: r, w: w} }
func (e *echo) Read(b []byte) (int, error)  { return e.r.Read(b) }
func (e *echo) Write(b []byte) (int, error) { return e.w.Write(b) }
func (e *echo) Resize(uint16, uint16) error { return nil }
func (e *echo) Close() error                { e.once.Do(func() { e.r.Close(); e.w.Close() }); return nil }

var _ = gate.CookieName
