// Package api connects the terminal gateway's authorization libraries.
package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/device"
	"agentdashboard/terminal/gateway/internal/gate"
	"agentdashboard/terminal/gateway/internal/liveness"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/webauthn"
	"agentdashboard/terminal/gateway/internal/wsterm"
)

const TicketTTL = 30 * time.Second
const StepWindow = 5 * time.Minute

type Config struct {
	Host, Machine, Web string
	Sessions           *session.Table
	Devices            *device.Registry
	Bridge             *wsterm.Bridge
	Shells             *shells.Manager
	Now                func() time.Time
	Start              func(context.Context, []string, term.Options) (wsterm.Terminal, error)
	Audit              *audit.Log
	// Agents are the other machines' terminal agents (T4). Nil means a registry
	// with no saved file, for this hub's origin and machine name.
	Agents *agents.Registry
}
type ticketBinding struct {
	session, machine, shell string            // machine "" is this hub
	owner                   *agents.OwnerAuth // an agent machine's pass, proof and tab (PB)
	id                      string            // the shell's id when the ticket was minted (FT2)
	tmux                    string            // tmux's own session id then ("$N", FT2b)
	server                  string            // and its server's pid (FT2c)
	expires                 time.Time
}
type API struct {
	config    Config
	handler   http.Handler
	routes    map[string][]string
	passkeyMu sync.Mutex
	mu        sync.Mutex
	tickets   map[[32]byte]ticketBinding
	assets    map[string]asset
	// passes are each session's pass and owner proof (PB item 1), in memory
	// only, by session id; guarded by mu.
	passes map[string]ownerPass
	// The agent handshakes in progress, by source (maxAgentHandshakes each);
	// guarded by mu.
	handshakes map[string]int
	// pingEvery, pongWithin and pongAllowance pace the hub's heartbeat on
	// agent sockets (gateway-1, review 184 F2); guarded by mu, so a test can
	// shorten them.
	pingEvery, pongWithin, pongAllowance time.Duration
}

func New(c Config) (*API, error) {
	u, err := url.Parse("https://" + c.Host)
	if err != nil || u.Host != c.Host || u.Hostname() == "" || c.Sessions == nil || c.Devices == nil || c.Bridge == nil || c.Shells == nil {
		return nil, errors.New("invalid API configuration")
	}
	if _, err := webauthn.NewVerifier(webauthn.Config{RPID: u.Hostname(), Origin: "https://" + c.Host}); err != nil {
		return nil, errors.New("invalid API host")
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.Agents == nil {
		devices := c.Devices
		if c.Agents, err = agents.New(agents.Config{Origin: "https://" + c.Host, Hub: c.Machine, Now: c.Now, Killed: func() bool { return devices.Counts().Killed }, Audit: c.Audit}); err != nil {
			return nil, errors.New("invalid API agents")
		}
	}
	// Agents sign over the hub's origin and may never take the hub's own name.
	if c.Agents.Origin() != "https://"+c.Host || c.Agents.Hub() != c.Machine {
		return nil, errors.New("agents registry is for another hub")
	}
	if c.Start == nil {
		c.Start = func(ctx context.Context, args []string, o term.Options) (wsterm.Terminal, error) {
			return term.Start(ctx, args, o)
		}
	}
	a := &API{config: c, tickets: make(map[[32]byte]ticketBinding), passes: make(map[string]ownerPass), handshakes: make(map[string]int), pingEvery: PingInterval, pongWithin: PingTimeout, pongAllowance: liveness.Allowance, routes: map[string][]string{
		"/": {"GET"}, "/api/enroll/begin": {"POST"}, "/api/challenge": {"POST"}, "/api/enroll/finish": {"POST"}, "/api/stepup/finish": {"POST"}, "/api/passkeys/add": {"POST"}, "/api/me": {"GET"}, "/api/devices": {"GET"}, "/api/devices/revoke": {"POST"}, "/api/devices/endorse": {"POST"}, "/api/shells": {"GET", "POST"}, "/api/shells/end": {"POST"}, "/api/ticket": {"POST"}, "/ws": {"GET"}, "/api/pair/mint": {"POST"}, "/api/pair/redeem": {"POST"}, "/api/pair/finish": {"POST"},
		"/api/pair/finish-key": {"POST"}, "/api/stepup/key": {"POST"},
		"/api/signin/challenge": {"POST"}, "/api/signin/key": {"POST"}, "/api/signin/passkey": {"POST"},
		"/api/machines": {"GET"}, "/agent/enroll": {"POST"}, "/agent/enroll/finish": {"POST"}, "/agent/connect": {"GET"}, "/agent/stream": {"GET"},
	}}
	if a.assets, err = loadAssets(c.Web); err != nil {
		return nil, err
	}
	for route := range a.assets {
		a.routes[route] = []string{"GET"}
	}
	a.handler, err = gate.New(gate.Config{Hosts: []string{c.Host}, Origin: "https://" + c.Host, Routes: a.routes, MaxBodyBytes: 32768, Audit: c.Audit}, http.HandlerFunc(a.dispatch))
	if err != nil {
		return nil, err
	}
	c.Sessions.OnEnd(func(id string) {
		a.mu.Lock()
		defer a.mu.Unlock()
		for key, t := range a.tickets {
			if t.session == id {
				delete(a.tickets, key)
			}
		}
		delete(a.passes, id)
	})
	// The agents are sent the live devices' owner keys (PB item 3).
	c.Agents.UseOwners(c.Devices.Owners)
	return a, nil
}
func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.handler.ServeHTTP(&jsonErrors{ResponseWriter: w}, r)
}

// Close shuts the gateway down: no agent connects from here on, handshakes in
// progress end, and the bridge's sockets close.
func (a *API) Close(ctx context.Context) error {
	a.config.Agents.Shutdown()
	return a.config.Bridge.Shutdown(ctx)
}

// reply sends v as JSON; a nil v (204) sends no body and no content type.
func reply(w http.ResponseWriter, status int, v any) {
	if v != nil {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(status)
	if v != nil {
		_ = json.NewEncoder(w).Encode(v)
	}
}
func refuse(w http.ResponseWriter, status int, code string) {
	reply(w, status, map[string]string{"error": code})
}
func registryError(w http.ResponseWriter, err error) {
	if errors.Is(err, device.ErrNotPaired) {
		refuse(w, 403, "not_paired")
		return
	}
	// DS1: the change took effect but was not saved; a restart could undo it.
	if errors.Is(err, device.ErrNotSaved) {
		refuse(w, 500, "not_saved")
		return
	}
	// PBc: a passkey cannot approve; the page says to approve from the app.
	if errors.Is(err, device.ErrApproveInApp) {
		refuse(w, 403, "approve_in_app")
		return
	}
	switch err.Error() {
	case "device: killed":
		refuse(w, 503, "killed")
	case "device: stale step-up":
		refuse(w, 403, "stepup_required")
	case "device: passkey limit", "device: key limit", "device: pairing limit", "device: challenge limit", "device: endorsement limit", "device: owners limit":
		refuse(w, 409, "limit")
	default:
		refuse(w, 403, "forbidden")
	}
}

type payload struct {
	Code              string `json:"code"`
	Grant             string `json:"grant"`
	Ceremony          string `json:"ceremony"`
	Label             string `json:"label"`
	Challenge         string `json:"challenge"`
	ClientDataJSON    string `json:"clientDataJSON"`
	AttestationObject string `json:"attestationObject"`
	CredentialID      string `json:"credentialId"`
	AuthenticatorData string `json:"authenticatorData"`
	Signature         string `json:"signature"`
	PublicKey         string `json:"publicKey"`
	Target            string `json:"target"`
	Name              string `json:"name"`
	Shell             string `json:"shell"`
	Machine           string `json:"machine"`
	// ID asks for a ticket to the shell with this id only (FT2).
	ID string `json:"id"`
	// PB: an unlock's pass statement, an agent machine's tab, and an
	// endorsement's owner proof.
	Pass  string                 `json:"pass"`
	Tab   *agentproto.Tab        `json:"tab"`
	Proof *agentproto.OwnerProof `json:"proof"`
}

func bin(s string) ([]byte, error) {
	b, e := base64.RawURLEncoding.Strict().DecodeString(s)
	if e != nil || s == "" || base64.RawURLEncoding.EncodeToString(b) != s {
		return nil, errors.New("bad binary")
	}
	return b, nil
}
func encode(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
func (a *API) dispatch(w http.ResponseWriter, r *http.Request) {
	if a.config.Devices.Counts().Killed {
		refuse(w, 503, "killed")
		return
	}
	var p payload
	if r.Method == "POST" {
		d := json.NewDecoder(r.Body)
		d.DisallowUnknownFields()
		if d.Decode(&p) != nil {
			refuse(w, 400, "bad_request")
			return
		}
		// Anything after the one object (even a stray closing bracket) is refused.
		if _, err := d.Token(); err != io.EOF {
			refuse(w, 400, "bad_request")
			return
		}
	}
	path := r.URL.Path
	public := path == "/" || strings.HasPrefix(path, "/assets/")
	byGrant := path == "/api/enroll/begin" || path == "/api/enroll/finish" || path == "/api/pair/redeem" || path == "/api/pair/finish" || path == "/api/pair/finish-key" || path == "/api/challenge" && p.Grant != "" ||
		strings.HasPrefix(path, "/api/signin/")
	// The agents' own routes are authorized by their signatures (agents.go).
	byAgent := strings.HasPrefix(path, "/agent/")
	var item session.Session
	if !public && !byGrant && !byAgent {
		id, _ := gate.SessionCookie(r)
		if !a.touch(id) {
			refuse(w, 401, "unauthorized")
			return
		}
		var ok bool
		item, ok = a.config.Sessions.Get(id)
		if !ok {
			refuse(w, 401, "unauthorized")
			return
		}
	}
	if public {
		file, ok := a.assets[path]
		if !ok {
			refuse(w, 404, "not_found")
			return
		}
		w.Header().Set("Content-Type", file.ctype)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(file.body)
		return
	}
	switch path {
	case "/api/enroll/begin":
		g, e := a.config.Devices.BeginEnrollment(p.Code)
		if e != nil {
			registryError(w, e)
			return
		}
		reply(w, 200, map[string]any{"grant": g})
	case "/api/challenge":
		a.challenge(w, p, item)
	case "/api/enroll/finish":
		a.finish(w, p, false)
	case "/api/pair/redeem":
		g, e := a.config.Devices.RedeemPairingCodeFrom(p.Code, gate.Source(r))
		if e != nil {
			registryError(w, e)
			return
		}
		reply(w, 200, map[string]any{"grant": g})
	case "/api/pair/finish":
		a.finish(w, p, true)
	case "/api/pair/finish-key":
		a.finishKey(w, p)
	case "/api/stepup/key":
		a.stepupKey(w, p, item)
	case "/api/signin/challenge":
		a.signinChallenge(w, p, gate.Source(r))
	case "/api/signin/key", "/api/signin/passkey":
		a.signin(w, p, path == "/api/signin/key", gate.Source(r))
	case "/api/pair/mint":
		code, e := a.config.Devices.MintPairingCode(item.ID)
		if e != nil {
			registryError(w, e)
			return
		}
		reply(w, 200, map[string]any{"code": code, "expiresAt": a.config.Now().Add(2 * time.Minute).UnixMilli()})
	case "/api/stepup/finish":
		a.stepup(w, p, item)
	case "/api/passkeys/add":
		a.addPasskey(w, p, item)
	case "/agent/enroll":
		a.agentEnroll(w, p)
	case "/agent/enroll/finish":
		a.agentEnrollFinish(w, p)
	case "/agent/connect":
		a.agentConnect(w, r)
	case "/agent/stream":
		a.agentStream(w, r)
	case "/api/machines":
		a.machines(w)
	case "/api/me":
		d, ok := a.config.Devices.DeviceInfo(item.DeviceID)
		if !ok || d.Revoked {
			refuse(w, 401, "unauthorized")
			return
		}
		var until any
		if !item.StepUp.IsZero() {
			until = item.StepUp.Add(StepWindow).UnixMilli()
		}
		reply(w, 200, map[string]any{"device": map[string]any{"id": d.ID, "label": d.Label}, "stepUpFresh": a.config.Devices.StepUpFresh(item.ID, StepWindow), "stepUpUntil": until, "machine": a.config.Machine})
	case "/api/devices":
		list := make([]any, 0)
		for _, d := range a.config.Devices.Devices() {
			if !d.Revoked {
				list = append(list, map[string]any{"id": d.ID, "label": d.Label, "created": d.Created.UnixMilli(), "self": d.ID == item.DeviceID, "passkeys": d.Passkeys,
					"endorsed": d.Endorsed, "ownerKeys": d.OwnerKeys})
			}
		}
		reply(w, 200, map[string]any{"devices": list})
	case "/api/devices/endorse":
		// PB item 4: the registry checks the fresh step-up and the proof.
		if p.Proof == nil {
			refuse(w, 400, "bad_request")
			return
		}
		if e := a.config.Devices.Endorse(item.ID, p.Target, *p.Proof); e != nil {
			registryError(w, e)
			return
		}
		reply(w, 204, nil)
	case "/api/devices/revoke":
		if e := a.config.Devices.Revoke(item.ID, p.Target); e != nil {
			registryError(w, e)
			return
		}
		reply(w, 204, nil)
	case "/api/shells", "/api/shells/end", "/api/ticket":
		// A session whose device is no longer live is not paired (FT2).
		if d, ok := a.config.Devices.DeviceInfo(item.DeviceID); !ok || d.Revoked {
			refuse(w, 403, "not_paired")
			return
		}
		if r.Method == "POST" && !a.config.Devices.StepUpFresh(item.ID, StepWindow) {
			refuse(w, 403, "stepup_required")
			return
		}
		a.shellRoute(w, r, p, item)
	case "/ws":
		a.socket(w, r, item)
	default:
		refuse(w, 404, "not_found")
	}
}
func (a *API) challenge(w http.ResponseWriter, p payload, item session.Session) {
	// A grant asks for a passkey registration or, for a pairing grant only (the
	// registry enforces that), an app-key challenge; never an assertion.
	if p.Grant != "" && p.Ceremony != "register" && p.Ceremony != "devicekey" {
		refuse(w, 403, "forbidden")
		return
	}
	b := device.Binding{SessionID: item.ID, GrantID: p.Grant}
	ch, e := a.config.Devices.Challenge(b, device.Ceremony(p.Ceremony))
	if e != nil {
		registryError(w, e)
		return
	}
	host, _ := url.Parse("https://" + a.config.Host)
	rp := host.Hostname()
	o := map[string]any{"challenge": encode(ch), "rpId": rp, "timeoutMs": 60000, "userVerification": "required"}
	if p.Ceremony == "register" {
		handle := make([]byte, 16)
		if _, e := io.ReadFull(rand.Reader, handle); e != nil {
			refuse(w, 403, "forbidden")
			return
		}
		label := "New device"
		if d, ok := a.config.Devices.DeviceInfo(item.DeviceID); ok {
			label = d.Label
		}
		o["rp"] = map[string]any{"id": rp, "name": "Lab terminal"}
		o["user"] = map[string]any{"id": encode(handle), "name": "lab-terminal · " + label, "displayName": label}
		o["pubKeyCredParams"] = []any{map[string]any{"type": "public-key", "alg": -7}}
		o["attestation"] = "none"
	}
	if p.Ceremony == "assert" {
		list := make([]any, 0)
		for _, id := range a.config.Devices.CredentialIDs(item.DeviceID) {
			list = append(list, map[string]any{"type": "public-key", "id": encode(id)})
		}
		o["allowCredentials"] = list
	}
	reply(w, 200, o)
}
func (a *API) finish(w http.ResponseWriter, p payload, pair bool) {
	ch, e := bin(p.Challenge)
	cd, e2 := bin(p.ClientDataJSON)
	ao, e3 := bin(p.AttestationObject)
	if e != nil || e2 != nil || e3 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	var d device.Device
	var item session.Session
	if pair {
		d, item, e = a.config.Devices.FinishPairing(p.Grant, p.Label, ch, cd, ao)
	} else {
		d, item, e = a.config.Devices.FinishEnrollment(p.Grant, p.Label, ch, cd, ao)
	}
	if e != nil {
		registryError(w, e)
		return
	}
	gate.SetSessionCookie(w, item.ID, 0)
	reply(w, 200, map[string]any{"device": map[string]any{"id": d.ID, "label": d.Label}})
}

// finishKey pairs a new device with the Lab Ops app's own Touch ID key (D10):
// the registry checks the grant, the single-use challenge and the v1 register
// proof bound to this origin, and refuses a key already on any device.
func (a *API) finishKey(w http.ResponseWriter, p payload) {
	ch, e := bin(p.Challenge)
	pub, e2 := bin(p.PublicKey)
	sig, e3 := bin(p.Signature)
	if e != nil || e2 != nil || e3 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	d, item, e := a.config.Devices.FinishPairingKey(p.Grant, p.Label, ch, pub, sig)
	if e != nil {
		registryError(w, e)
		return
	}
	gate.SetSessionCookie(w, item.ID, 0)
	reply(w, 200, map[string]any{"device": map[string]any{"id": d.ID, "label": d.Label}})
}

// stepupKey unlocks this session with the app key's v1 assert proof.
func (a *API) stepupKey(w http.ResponseWriter, p payload, item session.Session) {
	ch, e := bin(p.Challenge)
	pub, e2 := bin(p.PublicKey)
	sig, e3 := bin(p.Signature)
	if e != nil || e2 != nil || e3 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	old, had := a.pass(item.ID)
	next, e := a.config.Devices.DeviceKeyStepUpPass(item.ID, p.Pass, ch, pub, sig)
	if e != nil {
		registryError(w, e)
		return
	}
	a.keepPass(next.ID, p, keyProof(p), old, had)
	gate.SetSessionCookie(w, next.ID, 0)
	reply(w, 200, map[string]any{"stepUpUntil": next.StepUp.Add(StepWindow).UnixMilli()})
}

// signinChallenge serves a paired device that has no session (the app or the
// browser was closed, or the session ended). It names no credentials: the
// caller is unknown until its key or passkey answers.
func (a *API) signinChallenge(w http.ResponseWriter, p payload, source string) {
	var c device.Ceremony
	switch p.Ceremony {
	case "assert":
		c = device.Assert
	case "devicekey":
		c = device.DeviceKey
	default:
		refuse(w, 400, "bad_request")
		return
	}
	ch, e := a.config.Devices.SignInChallengeFrom(c, source)
	if e != nil {
		registryError(w, e)
		return
	}
	host, _ := url.Parse("https://" + a.config.Host)
	reply(w, 200, map[string]any{"challenge": encode(ch), "rpId": host.Hostname(), "timeoutMs": 60000, "userVerification": "required", "allowCredentials": []any{}})
}

// signin opens a stepped-up session for the device whose key or passkey answered.
func (a *API) signin(w http.ResponseWriter, p payload, key bool, source string) {
	ch, e := bin(p.Challenge)
	sig, e2 := bin(p.Signature)
	if e != nil || e2 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	var next session.Session
	if key {
		pub, e := bin(p.PublicKey)
		if e != nil {
			refuse(w, 400, "bad_request")
			return
		}
		_, next, e = a.config.Devices.SignInWithKeyPassFrom(source, p.Pass, ch, pub, sig)
		if e != nil {
			registryError(w, e)
			return
		}
	} else {
		id, e := bin(p.CredentialID)
		cd, e2 := bin(p.ClientDataJSON)
		ad, e3 := bin(p.AuthenticatorData)
		if e != nil || e2 != nil || e3 != nil {
			refuse(w, 400, "bad_request")
			return
		}
		_, next, e = a.config.Devices.SignInWithPasskeyPassFrom(source, p.Pass, ch, id, cd, ad, sig)
		if e != nil {
			registryError(w, e)
			return
		}
	}
	proof := passkeyProof(p)
	if key {
		proof = keyProof(p)
	}
	a.keepPass(next.ID, p, proof, ownerPass{}, false)
	gate.SetSessionCookie(w, next.ID, 0)
	reply(w, 200, map[string]any{"stepUpUntil": next.StepUp.Add(StepWindow).UnixMilli()})
}

func (a *API) stepup(w http.ResponseWriter, p payload, item session.Session) {
	ch, e := bin(p.Challenge)
	id, e2 := bin(p.CredentialID)
	cd, e3 := bin(p.ClientDataJSON)
	ad, e4 := bin(p.AuthenticatorData)
	sig, e5 := bin(p.Signature)
	if e != nil || e2 != nil || e3 != nil || e4 != nil || e5 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	old, had := a.pass(item.ID)
	next, e := a.config.Devices.StepUpPass(item.ID, p.Pass, ch, id, cd, ad, sig)
	if e != nil {
		registryError(w, e)
		return
	}
	a.keepPass(next.ID, p, passkeyProof(p), old, had)
	gate.SetSessionCookie(w, next.ID, 0)
	reply(w, 200, map[string]any{"stepUpUntil": next.StepUp.Add(StepWindow).UnixMilli()})
}
func (a *API) addPasskey(w http.ResponseWriter, p payload, item session.Session) {
	if !a.config.Devices.StepUpFresh(item.ID, StepWindow) {
		refuse(w, 403, "stepup_required")
		return
	}
	ch, e := bin(p.Challenge)
	cd, e2 := bin(p.ClientDataJSON)
	ao, e3 := bin(p.AttestationObject)
	if e != nil || e2 != nil || e3 != nil {
		refuse(w, 400, "bad_request")
		return
	}
	a.passkeyMu.Lock()
	defer a.passkeyMu.Unlock()
	d, ok := a.config.Devices.DeviceInfo(item.DeviceID)
	if !ok || d.Revoked {
		refuse(w, 403, "forbidden")
		return
	}
	if d.Passkeys >= 2 {
		refuse(w, 409, "limit")
		return
	}
	if e := a.config.Devices.AddPasskey(item.ID, ch, cd, ao); e != nil {
		registryError(w, e)
		return
	}
	reply(w, 204, nil)
}

func shellError(w http.ResponseWriter, e error) {
	switch {
	case errors.Is(e, shells.ErrName):
		refuse(w, 400, "bad_request")
	case errors.Is(e, shells.ErrLimit):
		refuse(w, 409, "limit")
	case errors.Is(e, shells.ErrNotFound):
		refuse(w, 404, "not_found")
	default:
		// tmux itself failed: the server's own trouble, not a refusal. It
		// answers as the same failure on an agent's machine does (FT2d; it
		// was 403 "forbidden"). The page shows its message for either code
		// and retries neither on these routes; its socket retry follows
		// /api/ticket, where a shell tmux cannot find is 404 "not_found".
		refuse(w, 503, "unavailable")
	}
}
func (a *API) shellRoute(w http.ResponseWriter, r *http.Request, p payload, item session.Session) {
	machine, ok := a.machineOf(r, p)
	if !ok {
		refuse(w, 400, "bad_request")
		return
	}
	if machine != "" {
		a.agentShellRoute(w, r, p, item.ID, machine)
		return
	}
	switch r.URL.Path {
	case "/api/shells":
		if r.Method == "GET" {
			list, e := a.config.Shells.List(r.Context())
			if e != nil {
				shellError(w, e)
				return
			}
			reply(w, 200, map[string]any{"machine": a.config.Machine, "max": shells.Max, "shells": list})
			return
		}
		s, e := a.config.Shells.CreateShell(r.Context(), p.Name)
		if e != nil {
			shellError(w, e)
			return
		}
		reply(w, 201, map[string]any{"name": s.Name, "id": s.ID})
	case "/api/shells/end":
		// TH1-7: the page names the shell's id too; a stale one is 404.
		if p.ID != "" && !shells.ValidID(p.ID) {
			refuse(w, 400, "bad_request")
			return
		}
		if e := a.config.Shells.End(r.Context(), p.Name, p.ID); e != nil {
			shellError(w, e)
			return
		}
		reply(w, 204, nil)
	case "/api/ticket":
		if !shells.Valid(p.Shell) || p.ID != "" && !shells.ValidID(p.ID) {
			refuse(w, 400, "bad_request")
			return
		}
		s, ok := a.config.Shells.Lookup(r.Context(), p.Shell)
		if !ok || p.ID != "" && s.ID != p.ID {
			refuse(w, 404, "not_found")
			return
		}
		a.mintTicket(w, item.ID, "", s.Name, s.ID, s.Session, s.Server, nil)
	}
}

// mintTicket binds a single-use socket ticket to the session, machine and
// shell, by its name, its id (FT2) and tmux's own session id (FT2b).
func (a *API) mintTicket(w http.ResponseWriter, sessionID, machine, shell, id, tmux, server string, owner *agents.OwnerAuth) {
	value, e := a.config.Sessions.MintTicket(sessionID)
	switch {
	case errors.Is(e, session.ErrSessionUnavailable):
		refuse(w, 401, "unauthorized")
		return
	case errors.Is(e, session.ErrTicketLimit):
		refuse(w, 409, "limit")
		return
	case e != nil:
		refuse(w, 503, "unavailable")
		return
	}
	expires := a.config.Now().Add(TicketTTL)
	a.mu.Lock()
	for k, t := range a.tickets {
		if !a.config.Now().Before(t.expires) {
			delete(a.tickets, k)
		}
	}
	a.tickets[sha256.Sum256([]byte(value))] = ticketBinding{sessionID, machine, shell, owner, id, tmux, server, expires}
	a.mu.Unlock()
	reply(w, 200, map[string]any{"ticket": value, "expiresAt": expires.UnixMilli(), "id": id})
}
func (a *API) socket(w http.ResponseWriter, r *http.Request, item session.Session) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q["ticket"]) != 1 || len(q["shell"]) != 1 || len(q["machine"]) > 1 || len(q) != 2+len(q["machine"]) {
		refuse(w, 400, "bad_request")
		return
	}
	machine, ok := a.normalMachine(q.Get("machine"))
	if !ok {
		refuse(w, 400, "bad_request")
		return
	}
	value, name := q.Get("ticket"), q.Get("shell")
	// Burn the table ticket on every presentation, including a wrong shell.
	used := a.config.Sessions.UseTicket(item.ID, value)
	key := sha256.Sum256([]byte(value))
	a.mu.Lock()
	binding, ok := a.tickets[key]
	delete(a.tickets, key)
	a.mu.Unlock()
	if !used || !ok || binding.session != item.ID || binding.machine != machine || binding.shell != name || !a.config.Now().Before(binding.expires) {
		refuse(w, 403, "forbidden")
		return
	}
	if !a.config.Devices.StepUpFresh(item.ID, StepWindow) {
		refuse(w, 403, "stepup_required")
		return
	}
	// The ticket is for the shell it was minted for: one of the same name
	// made since is another shell (FT2).
	if machine != "" {
		s, ok, err := a.config.Agents.Lookup(r.Context(), machine, name)
		if err != nil {
			agentError(w, err)
			return
		}
		if !ok || s.ID != binding.id || s.Session != binding.tmux || s.Server != binding.server {
			refuse(w, 404, "not_found")
			return
		}
		a.agentSocket(w, r, item.ID, machine, s, binding.owner)
		return
	}
	bound, ok := a.config.Shells.Lookup(r.Context(), name)
	if !ok || bound.ID != binding.id || bound.Session != binding.tmux || bound.Server != binding.server {
		refuse(w, 404, "not_found")
		return
	}
	// The PTY starts on the first resize, maybe much later: it attaches the
	// session the ticket was bound to, by tmux's own id, never by name, so a
	// later shell of the same name cannot be attached (review 198 F2).
	argv, e := a.config.Shells.AttachSession(binding.tmux)
	if e != nil {
		shellError(w, e)
		return
	}
	terminal := newLazy(r.Context(), argv, a.config.Start)
	// Just before the PTY starts, however late the first resize, the shell
	// must still be exactly the one bound (FT2c, review 201 F4).
	terminal.check = func() bool { return a.config.Shells.Verify(r.Context(), bound) }
	// Client input is activity: it keeps the session's idle deadline fresh.
	terminal.touch = func() bool { return a.touch(item.ID) }
	defer terminal.Close()
	a.config.Bridge.Handler(item.ID, terminal).ServeHTTP(w, r)
}
