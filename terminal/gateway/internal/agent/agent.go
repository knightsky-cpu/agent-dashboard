// Package agent is labterm-agent: it dials out to the hub's gateway, proves
// itself with its own key and serves this machine's lab-term-* shells
// (docs/briefs/t4-agents.md, Phase A). It never listens on any port.
package agent

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/liveness"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"
)

// Config is one agent: the hub it dials, this machine's enrolled name and key.
type Config struct {
	// Hub is the hub's origin exactly: https://host[:port], no path.
	Hub     string
	Machine string
	Key     *ecdsa.PrivateKey
	// Client carries every request and WebSocket dial; nil means a default client.
	Client *http.Client
	// Shells is this machine's lab-term-* tmux sessions (Run only).
	Shells *shells.Manager
	// Start opens a PTY running argv; nil means internal/term.Start.
	Start func(context.Context, []string, term.Options) (Terminal, error)
	// MinBackoff and MaxBackoff bound reconnect delays: 1 s and 60 s when zero.
	MinBackoff, MaxBackoff time.Duration
	// PingInterval and PingTimeout pace the control connection's heartbeat:
	// a ping every 15 s, answered within 10 s, when zero. While results are
	// flowing to the hub, the pong may take PingAllowance: 30 s when zero
	// (review 184 F2).
	PingInterval, PingTimeout, PingAllowance time.Duration
	// Jitter returns a number in [0, n); nil means math/rand/v2.
	Jitter func(n int64) int64
	// Log receives one plain line per connection event; nil discards.
	Log func(string)
	// StateDir is the agent's private state folder, which holds owner.json
	// (PB). Run requires it.
	StateDir string
	// Now is the agent's clock for the owner checks; nil means time.Now.
	Now func() time.Time
}

// Terminal is a running PTY, as internal/term.Process and the gateway's wsterm.Terminal.
type Terminal interface {
	io.ReadWriteCloser
	Resize(rows, cols uint16) error
}

type Agent struct {
	config Config
	origin string
	host   string
	// transport is cloned for each WebSocket dial so the dial's own
	// connection can be captured and dropped (see dial).
	transport *http.Transport
	streams   sync.WaitGroup
	// slots holds one token per open or opening stream, at most maxStreams.
	slots chan struct{}
	// beatExit, a test seam, runs as a session's heartbeat goroutine returns.
	beatExit atomic.Pointer[func()]
	// owner is the pinned owner keys (PB, owner.go).
	owner ownerPins
	// nonces are the tab nonces accepted in the last 5 minutes, with when.
	nonceMu sync.Mutex
	nonces  map[string]time.Time
	// started is when this process's agent was created, read once. Nonces are
	// memory only, so a tab or end statement signed before it is refused.
	// If the clock steps back below it, it is lowered to the corrected time.
	// It is kept wall-clock only (Round(0) drops the monotonic reading, which
	// never steps back), so every comparison with it sees a time sync step.
	startMu sync.Mutex
	started time.Time
}

// ParseHub accepts only an https origin: a host and an optional numeric port,
// nothing else, in exactly the form the hub's Origin check compares.
func ParseHub(s string) (string, error) {
	bad := errors.New("--hub must be https://host[:port] with no path")
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Opaque != "" || u.User != nil || u.Hostname() == "" || "https://"+u.Host != s || strings.HasSuffix(u.Host, ":") ||
		strings.ContainsAny(u.Host, " \t\r\n/@?#\\%") {
		return "", bad
	}
	for _, r := range u.Port() {
		if r < '0' || r > '9' {
			return "", bad
		}
	}
	return s, nil
}

func New(c Config) (*Agent, error) {
	origin, err := ParseHub(c.Hub)
	if err != nil {
		return nil, err
	}
	if !agentproto.ValidMachine(c.Machine) {
		return nil, errors.New("--machine must be 1 to 24 letters, digits or hyphens")
	}
	if !validKey(c.Key) {
		return nil, errors.New("a P-256 agent key is required")
	}
	client := &http.Client{Timeout: 30 * time.Second}
	if c.Client != nil {
		copied := *c.Client
		client = &copied
	}
	// Never follow a redirect: the Origin header and the agent's signatures
	// belong to this hub only.
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c.Client = client
	transport, _ := http.DefaultTransport.(*http.Transport)
	if client.Transport != nil {
		t, ok := client.Transport.(*http.Transport)
		if !ok {
			return nil, errors.New("agent: Client.Transport must be an *http.Transport")
		}
		transport = t
	}
	if transport == nil {
		transport = &http.Transport{}
	}
	if c.Start == nil {
		c.Start = func(ctx context.Context, argv []string, o term.Options) (Terminal, error) {
			return term.Start(ctx, argv, o)
		}
	}
	if c.MinBackoff <= 0 {
		c.MinBackoff = time.Second
	}
	if c.MaxBackoff <= 0 {
		c.MaxBackoff = time.Minute
	}
	if c.PingInterval <= 0 {
		c.PingInterval = 15 * time.Second
	}
	if c.PingTimeout <= 0 {
		c.PingTimeout = 10 * time.Second
	}
	if c.PingAllowance <= 0 {
		c.PingAllowance = liveness.Allowance
	}
	if c.Jitter == nil {
		c.Jitter = rand.Int64N
	}
	if c.Log == nil {
		c.Log = func(string) {}
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	return &Agent{config: c, origin: origin, host: strings.TrimPrefix(origin, "https://"), transport: transport,
		slots: make(chan struct{}, maxStreams), nonces: make(map[string]time.Time), started: c.Now().Round(0)}, nil
}

// validKey: a P-256 key whose D is in [1, N-1] and whose X, Y are exactly D
// times the base point (review 147 F13).
func validKey(k *ecdsa.PrivateKey) bool {
	if k == nil || k.Curve != elliptic.P256() || k.D == nil || k.X == nil || k.Y == nil || k.D.Sign() <= 0 || k.D.BitLen() > 256 {
		return false
	}
	priv, err := ecdh.P256().NewPrivateKey(k.D.FillBytes(make([]byte, 32)))
	if err != nil {
		return false
	}
	pub, err := k.PublicKey.ECDH()
	return err == nil && priv.PublicKey().Equal(pub)
}

var enrollCode = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

func encode(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// decode accepts only canonical unpadded base64url, as the gateway does.
func decode(s string) ([]byte, bool) {
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || s == "" || encode(b) != s {
		return nil, false
	}
	return b, true
}

// Enroll trades a one-time code for the hub's trust in this agent's key.
func (a *Agent) Enroll(ctx context.Context, code string) error {
	if !enrollCode.MatchString(code) {
		return errors.New("the one-time code is malformed")
	}
	var answer struct {
		Challenge string `json:"challenge"`
	}
	if err := a.post(ctx, "/agent/enroll", map[string]string{"code": code, "machine": a.config.Machine,
		"publicKey": encode(agentproto.MarshalPublic(&a.config.Key.PublicKey))}, &answer); err != nil {
		return err
	}
	ch, ok := decode(answer.Challenge)
	if !ok {
		return errors.New("the hub sent a malformed challenge")
	}
	sig, err := a.sign(agentproto.Enroll, ch, "")
	if err != nil {
		return err
	}
	return a.post(ctx, "/agent/enroll/finish", map[string]string{"challenge": answer.Challenge, "signature": sig}, nil)
}

func (a *Agent) sign(p agentproto.Purpose, challenge []byte, stream string) (string, error) {
	msg, err := agentproto.Message(p, a.origin, a.config.Machine, challenge, stream)
	if err != nil {
		return "", errors.New("the hub sent a malformed challenge")
	}
	sig, err := agentproto.Sign(a.config.Key, msg)
	if err != nil {
		return "", err
	}
	return encode(sig), nil
}

// post sends one JSON request with the hub's exact Origin. Only a 2xx answer
// succeeds; the hub's error body is never echoed. into, when set, is decoded
// strictly from a capped body.
func (a *Agent) post(ctx context.Context, path string, body any, into any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.origin+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Origin", a.origin)
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.config.Client.Do(req)
	if err != nil {
		return errors.New("cannot reach the hub")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("the hub refused enrollment (HTTP %d)", resp.StatusCode)
	}
	if into == nil {
		return nil
	}
	d := json.NewDecoder(io.LimitReader(resp.Body, 4096))
	d.DisallowUnknownFields()
	if err := d.Decode(into); err != nil || d.Decode(new(any)) != io.EOF {
		return errors.New("the hub sent a malformed answer")
	}
	return nil
}
