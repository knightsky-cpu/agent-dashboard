// Package agents is the hub's side of the terminal agents (docs/briefs/t4-agents.md,
// Phase A): the enrolled agents and their durable file, one-time enrollment
// codes, single-use challenges, the live connection per machine, requests by id
// and the rendezvous of attached streams. It holds no HTTP or session logic; the
// api package authorizes the owner's requests before calling in here.
package agents

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/liveness"
	"agentdashboard/terminal/gateway/internal/shells"

	"github.com/coder/websocket"
)

var (
	ErrBadRequest = errors.New("agents: bad request")
	ErrForbidden  = errors.New("agents: forbidden")
	ErrNotFound   = errors.New("agents: not found")
	ErrLimit      = errors.New("agents: limit")
	// ErrOffline covers every reason the machine cannot answer now: no live
	// connection, a timeout, too many requests in flight, or the agent's own
	// "unavailable". The page shows all of them as 503 unavailable.
	ErrOffline = errors.New("agents: unavailable")
	// ErrSessionEnded: the stream's Touch reports the owner's session over.
	ErrSessionEnded = errors.New("agents: session ended")
	// ErrUnauthorized: the agent refused an attach or end because the owner's
	// pass, proof or tab did not verify (PB item 6).
	ErrUnauthorized = errors.New("agents: owner unverified")
)

const (
	CodeTTL      = 10 * time.Minute
	CodeAttempts = 5
	ChallengeTTL = time.Minute
	MaxInFlight  = 16
	// Request and stream timeouts, unless the config sets shorter ones (tests).
	RequestTimeout = 10 * time.Second
	StreamTimeout  = 10 * time.Second
)

type Config struct {
	Origin, Hub string // the hub's origin (https://host[:port]) and its own machine name
	Now         func() time.Time
	// Saved is the agents.json of an earlier run (nil: none). Anything else,
	// even empty, must decode in full or New refuses it.
	Saved          []byte
	Save           func([]byte) error
	RequestTimeout time.Duration
	StreamTimeout  time.Duration
	// Killed reports the kill switch (nil: never on). While it is on no agent
	// connects, no stream is claimed and no enrollment starts.
	Killed func() bool
	// Audit receives the agents' enrollments, removals, connections and
	// disconnections, with the machine name tagged (nil: none).
	Audit *audit.Log
	// Owners is the owners frame's content: the live devices' owner keys and
	// endorsements (PB item 3; nil: no owners frame is sent). Each link
	// looks every OwnersEvery (1 s when zero) and sends it when it changed.
	Owners      func() agentproto.Owners
	OwnersEvery time.Duration
}

type Machine struct {
	Name   string
	Online bool
	// Owner is the connected agent's hello status, "<n>:<8 hex>" (PB item
	// 7): "" when offline or when it reported none (not pinned).
	Owner string
}

// OwnerAuth is what binds an attach or end to the owner (PB item 2): the
// session's pass and its owner proof, and the page's tab for this request.
type OwnerAuth struct {
	Pass  string
	Proof agentproto.OwnerProof
	Tab   agentproto.Tab
}

// apply puts the owner's parts on a frame; nil leaves it unsigned.
func (o *OwnerAuth) apply(f *agentproto.Frame) {
	if o == nil {
		return
	}
	proof, tab := o.Proof, o.Tab
	f.Pass, f.Proof, f.Tab = o.Pass, &proof, &tab
}

type agent struct {
	machine string
	key     []byte // 65-byte uncompressed P-256 point
}

type code struct {
	digest   [32]byte
	expires  time.Time
	failures int
}

type enrollment struct {
	challenge []byte
	machine   string
	key       []byte
	expires   time.Time
}

type pendingStream struct {
	machine string
	ch      chan *Stream // buffered 1; filled under the lock by ClaimStream
}

type Registry struct {
	config  Config
	mu      sync.Mutex
	agents  map[string]agent // by lower-case machine name
	saved   []byte
	code    *code
	enroll  *enrollment
	links   map[string]*Link // by machine name as enrolled
	pending map[string]*pendingStream
	streams map[*Stream]struct{}
	// closed is set for good by Shutdown. epoch is cancelled by every
	// CloseAll, which ends the handshakes in progress, then renewed unless closed.
	closed bool
	epoch  context.Context
	cut    context.CancelFunc
	// removeHook, a test seam, runs after Remove releases the lock and before
	// it closes the removed agent's link and streams.
	removeHook func()
}

func New(c Config) (*Registry, error) {
	u, err := url.Parse(c.Origin)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil || "https://"+u.Host != c.Origin {
		return nil, errors.New("agents: origin must be https://host[:port]")
	}
	if c.Hub == "" {
		return nil, errors.New("agents: the hub's machine name is required")
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.RequestTimeout <= 0 {
		c.RequestTimeout = RequestTimeout
	}
	if c.StreamTimeout <= 0 {
		c.StreamTimeout = StreamTimeout
	}
	if c.OwnersEvery <= 0 {
		c.OwnersEvery = time.Second
	}
	r := &Registry{config: c, agents: make(map[string]agent), links: make(map[string]*Link), pending: make(map[string]*pendingStream), streams: make(map[*Stream]struct{})}
	r.epoch, r.cut = context.WithCancel(context.Background())
	if c.Saved != nil {
		if r.agents, err = decode(c.Saved, c.Hub); err != nil {
			return nil, err
		}
		r.saved = encode(r.agents)
	}
	return r, nil
}

// record writes an agent event to the audit log, if there is one. It is
// called with the registry's lock released.
func (r *Registry) record(kind audit.Kind, machine string, route audit.Route, reason audit.Reason) {
	if r.config.Audit != nil {
		_ = r.config.Audit.RecordAgent(kind, machine, route, reason)
	}
}

// stoppedLocked: shut down, or the kill switch is on.
func (r *Registry) stoppedLocked() bool {
	return r.closed || r.config.Killed != nil && r.config.Killed()
}

// Context is cancelled by the next CloseAll or Shutdown: an agent handshake
// runs under it, so the kill switch and shutdown end the ones in progress.
func (r *Registry) Context() context.Context {
	r.mu.Lock()
	defer r.mu.Unlock()
	// Killed or shut down: an already-cancelled context, never the fresh epoch
	// CloseAll made for after the kill is cleared (review 148 B3).
	if r.stoppedLocked() {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		return ctx
	}
	return r.epoch
}

// Closed reports whether Shutdown has run.
func (r *Registry) Closed() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.closed
}

func (r *Registry) Origin() string { return r.config.Origin }
func (r *Registry) Hub() string    { return r.config.Hub }

// Durable state: {"version":1,"agents":[{"machine","publicKey"}]}, sorted by
// machine, so the same agents always give the same bytes.
type savedState struct {
	Version int          `json:"version"`
	Agents  []savedAgent `json:"agents"`
}
type savedAgent struct {
	Machine   string `json:"machine"`
	PublicKey []byte `json:"publicKey"`
}

func encode(agents map[string]agent) []byte {
	out := savedState{Version: 1, Agents: []savedAgent{}}
	for _, a := range agents {
		out.Agents = append(out.Agents, savedAgent{a.machine, a.key})
	}
	sort.Slice(out.Agents, func(i, j int) bool { return out.Agents[i].Machine < out.Agents[j].Machine })
	b, _ := json.Marshal(out)
	return b
}

// decode is strict: unknown fields, trailing data, bad names or keys, the
// hub's own name and duplicates refuse the whole file.
func decode(data []byte, hub string) (map[string]agent, error) {
	bad := errors.New("agents: saved state is not valid")
	var in savedState
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&in) != nil || in.Version != 1 || in.Agents == nil {
		return nil, bad
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, bad
	}
	out := make(map[string]agent)
	keys := make(map[string]bool)
	for _, a := range in.Agents {
		id := strings.ToLower(a.Machine)
		if !agentproto.ValidMachine(a.Machine) || strings.EqualFold(a.Machine, hub) || out[id].machine != "" || keys[string(a.PublicKey)] {
			return nil, bad
		}
		if _, err := agentproto.PublicKey(a.PublicKey); err != nil {
			return nil, bad
		}
		keys[string(a.PublicKey)] = true
		out[id] = agent{a.Machine, bytes.Clone(a.PublicKey)}
	}
	return out, nil
}

// persistLocked saves when the durable state changed. It reports failure so
// an enrollment or a removal can be undone: nothing stands unless it is saved.
func (r *Registry) persistLocked() error {
	if r.config.Save == nil {
		return nil
	}
	b := encode(r.agents)
	if bytes.Equal(b, r.saved) {
		return nil
	}
	if err := r.config.Save(b); err != nil {
		return err
	}
	r.saved = b
	return nil
}

// NewCode starts an enrollment window: 8 digits, 10 minutes, 5 failed
// attempts. It replaces any earlier code and any enrollment in progress.
func (r *Registry) NewCode() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(100_000_000))
	if err != nil {
		return "", err
	}
	value := fmt.Sprintf("%08d", n.Int64())
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stoppedLocked() {
		return "", ErrForbidden
	}
	r.code = &code{digest: sha256.Sum256([]byte(value)), expires: r.config.Now().Add(CodeTTL)}
	r.enroll = nil
	return value, nil
}

func (r *Registry) takenLocked(machine string, key []byte) bool {
	if strings.EqualFold(machine, r.config.Hub) || r.agents[strings.ToLower(machine)].machine != "" {
		return true
	}
	for _, a := range r.agents {
		if bytes.Equal(a.key, key) {
			return true
		}
	}
	return false
}

// BeginEnroll checks the code (constant time, single use) and returns the
// 32-byte challenge the agent signs with purpose enroll. Malformed input is
// refused before the code is looked at and costs no attempt.
func (r *Registry) BeginEnroll(value, machine string, publicKey []byte) ([]byte, error) {
	if !agentproto.ValidMachine(machine) {
		return nil, ErrBadRequest
	}
	if _, err := agentproto.PublicKey(publicKey); err != nil {
		return nil, ErrBadRequest
	}
	challenge, err := Challenge()
	if err != nil {
		return nil, ErrOffline
	}
	digest := sha256.Sum256([]byte(value))
	// Only refusals that cost a live code are audited: anything else is noise
	// anyone can send, and has no enrollment behind it (gateway-4).
	refused := audit.NoReason
	defer func() {
		if refused != audit.NoReason {
			r.record(audit.AgentEnrollRefused, machine, audit.AgentEnrollRoute, refused)
		}
	}()
	r.mu.Lock()
	defer r.mu.Unlock()
	// Shut down: unavailable (503), even with a code given out just before.
	if r.closed {
		return nil, ErrOffline
	}
	if r.stoppedLocked() {
		return nil, ErrForbidden
	}
	c := r.code
	if c == nil || !r.config.Now().Before(c.expires) {
		r.code = nil
		return nil, ErrForbidden
	}
	if subtle.ConstantTimeCompare(digest[:], c.digest[:]) != 1 {
		if c.failures++; c.failures >= CodeAttempts {
			r.code = nil
		}
		refused = audit.AgentCode
		return nil, ErrForbidden
	}
	r.code = nil
	if r.takenLocked(machine, publicKey) {
		refused = audit.AgentTaken
		return nil, ErrForbidden
	}
	r.enroll = &enrollment{challenge: challenge, machine: machine, key: bytes.Clone(publicKey), expires: r.config.Now().Add(ChallengeTTL)}
	return bytes.Clone(challenge), nil
}

// FinishEnroll stores the agent when the signature over the enroll message
// verifies. Any attempt that names the challenge uses it up, right or wrong.
func (r *Registry) FinishEnroll(challenge, signature []byte) (err error) {
	// The outcome is audited only for the pending enrollment the challenge
	// names: a finish with nothing behind it is noise (gateway-4).
	machine, refused := "", audit.NoReason
	defer func() {
		switch {
		case machine == "":
		case err == nil:
			r.record(audit.AgentEnrolled, machine, audit.AgentEnrollRoute, audit.NoReason)
		case refused != audit.NoReason:
			r.record(audit.AgentEnrollRefused, machine, audit.AgentEnrollRoute, refused)
		}
	}()
	r.mu.Lock()
	defer r.mu.Unlock()
	e := r.enroll
	// Killed or shut down: the challenge is used up and nothing is stored
	// (review 148 B1); shut down answers unavailable (503).
	if r.closed {
		r.enroll = nil
		return ErrOffline
	}
	if r.stoppedLocked() {
		r.enroll = nil
		return ErrForbidden
	}
	// A finish that does not name the pending challenge is someone else's:
	// it leaves the enrollment in progress alone (gateway-3).
	if e == nil || len(challenge) != len(e.challenge) || subtle.ConstantTimeCompare(challenge, e.challenge) != 1 {
		return ErrForbidden
	}
	r.enroll = nil
	machine = e.machine
	if !r.config.Now().Before(e.expires) {
		refused = audit.Expired
		return ErrForbidden
	}
	// No recheck of the name is needed: a pending enrollment exists only
	// between BeginEnroll's check and here, and NewCode discards it.
	if !verify(e.key, agentproto.Enroll, r.config.Origin, e.machine, e.challenge, "", signature) {
		refused = audit.AgentSignature
		return ErrForbidden
	}
	id := strings.ToLower(e.machine)
	r.agents[id] = agent{e.machine, e.key}
	if err := r.persistLocked(); err != nil {
		delete(r.agents, id)
		return ErrOffline
	}
	return nil
}

func verify(key []byte, p agentproto.Purpose, origin, machine string, challenge []byte, stream string, signature []byte) bool {
	pub, err := agentproto.PublicKey(key)
	if err != nil {
		return false
	}
	msg, err := agentproto.Message(p, origin, machine, challenge, stream)
	if err != nil {
		return false
	}
	return agentproto.Verify(pub, msg, signature)
}

func (r *Registry) lookup(machine string) (agent, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	a := r.agents[strings.ToLower(machine)]
	return a, a.machine != "" && a.machine == machine
}

// Verify checks a connect or stream signature from an enrolled machine, by
// its exact enrolled name.
func (r *Registry) Verify(p agentproto.Purpose, machine string, challenge []byte, stream string, signature []byte) bool {
	if p == agentproto.Enroll {
		return false
	}
	a, ok := r.lookup(machine)
	return ok && verify(a.key, p, r.config.Origin, machine, challenge, stream, signature)
}

// Remove forgets an agent and ends its connection and streams at once. The
// removal stands only once agents.json is saved: on a save error the agent
// stays, connected, and Remove returns ErrOffline (review 145 F6).
func (r *Registry) Remove(machine string) error {
	if !agentproto.ValidMachine(machine) {
		return ErrBadRequest
	}
	r.mu.Lock()
	id := strings.ToLower(machine)
	a := r.agents[id]
	if a.machine == "" {
		r.mu.Unlock()
		return ErrNotFound
	}
	delete(r.agents, id)
	if err := r.persistLocked(); err != nil {
		r.agents[id] = a
		r.mu.Unlock()
		return ErrOffline
	}
	// The link leaves the map in this same locked step, so no request finds
	// it between here and its Close (review 150 M5).
	link := r.links[a.machine]
	delete(r.links, a.machine)
	var ended []*Stream
	for s := range r.streams {
		if s.machine == a.machine {
			ended = append(ended, s)
		}
	}
	for id, p := range r.pending {
		if p.machine == a.machine {
			delete(r.pending, id)
			p.ch <- nil
		}
	}
	r.mu.Unlock()
	r.record(audit.AgentRemoved, a.machine, audit.RootRoute, audit.NoReason)
	if r.removeHook != nil {
		r.removeHook()
	}
	if link != nil {
		link.Close()
	}
	for _, s := range ended {
		s.Close()
	}
	return nil
}

// CloseAll ends every live connection and stream (the kill switch), every
// handshake in progress, every stream offer, and the enrollment window: a
// code or challenge given out before it no longer enrolls.
func (r *Registry) CloseAll() {
	r.mu.Lock()
	r.cut()
	if !r.closed {
		r.epoch, r.cut = context.WithCancel(context.Background())
	}
	r.code = nil
	r.enroll = nil
	var links []*Link
	for _, l := range r.links {
		links = append(links, l)
	}
	var ended []*Stream
	for s := range r.streams {
		ended = append(ended, s)
	}
	// A waiting OpenStream is woken now, not at its timeout.
	for _, p := range r.pending {
		p.ch <- nil
	}
	r.pending = make(map[string]*pendingStream)
	r.mu.Unlock()
	for _, l := range links {
		l.Close()
	}
	for _, s := range ended {
		s.Close()
	}
}

// Shutdown is CloseAll for good: from now on no agent connects, no stream is
// offered or claimed, and no enrollment starts.
func (r *Registry) Shutdown() {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	r.CloseAll()
}

// Machines lists the enrolled agents by name, with whether each is connected.
func (r *Registry) Machines() []Machine {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]Machine, 0, len(r.agents))
	for _, a := range r.agents {
		m := Machine{Name: a.machine}
		if l := r.links[a.machine]; l != nil {
			m.Online, m.Owner = true, l.owner
		}
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Link is one live /agent/connect connection.
type Link struct {
	registry *Registry
	machine  string
	send     func(context.Context, []byte) error
	hangup   func()
	mu       sync.Mutex
	next     uint64
	waiting  map[string]chan agentproto.Frame
	once     sync.Once
	done     chan struct{}
	// owner is the agent's hello status (PB item 7), under the registry's lock.
	owner string
}

// UseOwners sets the owners frame's source (Config.Owners), for a registry
// made before the device registry it reads.
func (r *Registry) UseOwners(source func() agentproto.Owners) {
	r.mu.Lock()
	r.config.Owners = source
	r.mu.Unlock()
}

// SetOwner records the agent's hello status, already checked by the caller
// with agentproto.ValidOwnerStatus ("" for none).
func (l *Link) SetOwner(status string) {
	l.registry.mu.Lock()
	l.owner = status
	l.registry.mu.Unlock()
}

// StartOwners starts the link's owners frames, once the agent has its ready:
// the owners list now, and again each time it changes, until the link ends.
// An agent that reported no pin is never sent an empty list (the lead's
// ruling): its first frame waits until a device exists. A failed write ends
// the link, as a failed request does.
func (l *Link) StartOwners() {
	l.registry.mu.Lock()
	source := l.registry.config.Owners
	pinned := l.owner != ""
	l.registry.mu.Unlock()
	if source == nil {
		return
	}
	go func() {
		var last, refused []byte
		tick := time.NewTicker(l.registry.config.OwnersEvery)
		defer tick.Stop()
		for {
			o := source()
			if o.Keys == nil {
				o.Keys = []agentproto.OwnerKey{}
			}
			if o.Endorsements == nil {
				o.Endorsements = []agentproto.Endorsement{}
			}
			b := agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &o})
			// TH1-4: an agent refuses a frame over MaxFrame and the link would
			// close. Over it, send the keys alone if they fit (removals keep
			// flowing, additions wait), else nothing. The choice is made once
			// per change of the full frame.
			if len(b) > agentproto.MaxFrame {
				if bytes.Equal(b, refused) {
					b = last
				} else {
					refused = b
					b = agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &agentproto.Owners{Keys: o.Keys, Endorsements: []agentproto.Endorsement{}}})
					if len(b) > agentproto.MaxFrame {
						b = last
					}
				}
			} else {
				refused = nil
			}
			if !bytes.Equal(b, last) && (pinned || len(o.Keys) > 0) {
				ctx, cancel := context.WithTimeout(context.Background(), l.registry.config.RequestTimeout)
				err := l.send(ctx, b)
				cancel()
				if err != nil {
					l.Close()
					return
				}
				last, pinned = b, true
			}
			select {
			case <-l.done:
				return
			case <-tick.C:
			}
		}
	}()
}

// Connect checks the agent's connect signature over the hub's challenge and,
// in the same step, makes this the machine's live connection, replacing an
// older one. The key that verifies is the one enrolled at that moment, so a
// key removed meanwhile can never take the link. send writes one text frame;
// hangup closes the transport. Nothing is connected while killed or shut down.
func (r *Registry) Connect(machine string, challenge, signature []byte, send func(context.Context, []byte) error, hangup func()) (*Link, error) {
	l := &Link{registry: r, machine: machine, send: send, hangup: hangup, waiting: make(map[string]chan agentproto.Frame), done: make(chan struct{})}
	r.mu.Lock()
	a := r.agents[strings.ToLower(machine)]
	if r.stoppedLocked() || a.machine == "" || a.machine != machine || !verify(a.key, agentproto.Connect, r.config.Origin, machine, challenge, "", signature) {
		r.mu.Unlock()
		return nil, ErrForbidden
	}
	old := r.links[machine]
	r.links[machine] = l
	r.mu.Unlock()
	if old != nil {
		r.record(audit.AgentReplaced, machine, audit.AgentConnectRoute, audit.NoReason)
		old.Close()
	} else {
		r.record(audit.AgentConnected, machine, audit.AgentConnectRoute, audit.NoReason)
	}
	return l, nil
}

func (l *Link) Done() <-chan struct{} { return l.done }

// Close ends the link: waiting requests fail, the transport is hung up, and
// the machine goes offline unless a newer link has replaced this one.
func (l *Link) Close() {
	l.once.Do(func() {
		l.registry.mu.Lock()
		current := l.registry.links[l.machine] == l
		if current {
			delete(l.registry.links, l.machine)
		}
		l.registry.mu.Unlock()
		// Only the machine's own link going away takes it offline; a replaced
		// or removed link was audited as such.
		if current {
			l.registry.record(audit.AgentDisconnected, l.machine, audit.AgentConnectRoute, audit.NoReason)
		}
		l.mu.Lock()
		close(l.done)
		l.waiting = nil
		l.mu.Unlock()
		if l.hangup != nil {
			l.hangup()
		}
	})
}

// Deliver hands an agent frame to the request waiting for it. Only results
// are allowed; false means the agent broke the protocol and the link must end.
// A result nobody waits for (it came after its timeout) is dropped.
func (l *Link) Deliver(f agentproto.Frame) bool {
	if f.Type != "result" || f.ID == "" {
		return false
	}
	l.mu.Lock()
	ch := l.waiting[f.ID]
	delete(l.waiting, f.ID)
	l.mu.Unlock()
	if ch != nil {
		ch <- f
	}
	return true
}

func (r *Registry) request(ctx context.Context, machine string, f agentproto.Frame) (agentproto.Frame, error) {
	// One time limit covers the write and the wait for the reply together
	// (review 151 N1).
	deadline := time.Now().Add(r.config.RequestTimeout)
	r.mu.Lock()
	l := r.links[machine]
	// Killed or shut down, even before CloseAll has closed the links (review 148 B2).
	if r.stoppedLocked() {
		l = nil
	}
	r.mu.Unlock()
	if l == nil {
		return agentproto.Frame{}, ErrOffline
	}
	l.mu.Lock()
	if l.waiting == nil || len(l.waiting) >= MaxInFlight {
		l.mu.Unlock()
		return agentproto.Frame{}, ErrOffline
	}
	l.next++
	f.ID = strconv.FormatUint(l.next, 10)
	ch := make(chan agentproto.Frame, 1)
	l.waiting[f.ID] = ch
	l.mu.Unlock()
	forget := func() {
		l.mu.Lock()
		if l.waiting != nil {
			delete(l.waiting, f.ID)
		}
		l.mu.Unlock()
	}
	// A caller that has already given up sends nothing. The write itself runs on
	// the hub's own time limit, never the caller's context: a cancelled browser
	// request must not cut the frame (which ends the WebSocket) or take a
	// healthy agent offline. Only a real write failure closes the link (review 150 F1).
	if ctx.Err() != nil {
		forget()
		return agentproto.Frame{}, ErrOffline
	}
	sctx, scancel := context.WithDeadline(context.Background(), deadline)
	err := l.send(sctx, agentproto.Encode(f))
	scancel()
	if err != nil {
		forget()
		l.Close()
		return agentproto.Frame{}, ErrOffline
	}
	ctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	select {
	case res := <-ch:
		switch res.Error {
		case "":
			return res, nil
		case "not_found":
			return res, ErrNotFound
		case "limit":
			return res, ErrLimit
		case "bad_request":
			return res, ErrBadRequest
		case "unauthorized":
			return res, ErrUnauthorized
		default:
			return res, ErrOffline
		}
	case <-l.done:
		return agentproto.Frame{}, ErrOffline
	case <-ctx.Done():
		forget()
		return agentproto.Frame{}, ErrOffline
	}
}

// List returns the machine's lab-term shells; any other name, and any shell
// without a valid id (FT2) or tmux session id (FT2b), is dropped.
func (r *Registry) List(ctx context.Context, machine string) ([]agentproto.Shell, error) {
	res, err := r.request(ctx, machine, agentproto.Frame{Type: "list"})
	if err != nil {
		return nil, err
	}
	out := make([]agentproto.Shell, 0, len(res.Shells))
	for _, s := range res.Shells {
		if shells.Valid(s.Name) && shells.ValidID(s.ID) && shells.ValidSession(s.Session) && shells.ValidServer(s.Server) {
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Create makes a shell on the machine and returns its name.
func (r *Registry) Create(ctx context.Context, machine, name string) (string, error) {
	s, err := r.CreateShell(ctx, machine, name)
	return s.Name, err
}

// CreateShell makes a shell on the machine and returns its name and id. A
// result without a valid id is not a shell the hub can hand on (FT2).
func (r *Registry) CreateShell(ctx context.Context, machine, name string) (agentproto.Shell, error) {
	if name != "" && !shells.Valid(name) {
		return agentproto.Shell{}, ErrBadRequest
	}
	res, err := r.request(ctx, machine, agentproto.Frame{Type: "create", Name: name})
	if err != nil {
		return agentproto.Shell{}, err
	}
	if !shells.Valid(res.Name) || name != "" && res.Name != name || !shells.ValidID(res.ShellID) {
		return agentproto.Shell{}, ErrOffline
	}
	return agentproto.Shell{Name: res.Name, ID: res.ShellID}, nil
}

func (r *Registry) End(ctx context.Context, machine, name string) error {
	return r.EndAs(ctx, machine, name, "", nil)
}

// EndAs ends the shell with the owner's pass, proof and tab (PB item 2).
func (r *Registry) EndAs(ctx context.Context, machine, name, id string, owner *OwnerAuth) error {
	// TH1-7: a given id must be a valid shell id; it goes in the frame so the
	// agent ends only that shell. An empty id is the name-only end.
	if !shells.Valid(name) || id != "" && !shells.ValidID(id) {
		return ErrBadRequest
	}
	f := agentproto.Frame{Type: "end", Name: name, ShellID: id}
	owner.apply(&f)
	_, err := r.request(ctx, machine, f)
	return err
}

func (r *Registry) Exists(ctx context.Context, machine, name string) (bool, error) {
	_, ok, err := r.Lookup(ctx, machine, name)
	return ok, err
}

// Lookup returns the named shell on the machine, with its id.
func (r *Registry) Lookup(ctx context.Context, machine, name string) (agentproto.Shell, bool, error) {
	if !shells.Valid(name) {
		return agentproto.Shell{}, false, ErrBadRequest
	}
	list, err := r.List(ctx, machine)
	if err != nil {
		return agentproto.Shell{}, false, err
	}
	for _, s := range list {
		if s.Name == name {
			return s, true, nil
		}
	}
	return agentproto.Shell{}, false, nil
}

// StreamConn is the agent's /agent/stream WebSocket, as the hub holds it.
type StreamConn interface {
	Read(context.Context) (websocket.MessageType, []byte, error)
	Write(context.Context, websocket.MessageType, []byte) error
	CloseNow() error
}

// OpenStream asks the agent to attach the shell, by tmux's own session id
// (FT2b: the one the ticket was bound to; the agent attaches only that
// session, still under that name), and waits, within the stream timeout, for
// the agent's /agent/stream connection to claim the new stream id.
//
// FT2c (review 201 F4): the attach names the whole binding, tmux's server
// pid, the session id and the shell id; the agent checks all three before it
// attaches, and again before the PTY starts.
func (r *Registry) OpenStream(ctx context.Context, machine string, bound agentproto.Shell) (*Stream, error) {
	return r.OpenStreamAs(ctx, machine, bound, nil)
}

// OpenStreamAs is OpenStream with the owner's pass, proof and tab on the
// attach (PB item 2).
func (r *Registry) OpenStreamAs(ctx context.Context, machine string, bound agentproto.Shell, owner *OwnerAuth) (*Stream, error) {
	if !shells.Valid(bound.Name) || !shells.ValidSession(bound.Session) || !shells.ValidID(bound.ID) || !shells.ValidServer(bound.Server) {
		return nil, ErrBadRequest
	}
	raw := make([]byte, 24)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return nil, ErrOffline
	}
	id := base64.RawURLEncoding.EncodeToString(raw)
	// The channel receives once: the claimed stream, or nil when the offer is
	// withdrawn (CloseAll, Remove).
	p := &pendingStream{machine: machine, ch: make(chan *Stream, 1)}
	r.mu.Lock()
	if r.stoppedLocked() {
		r.mu.Unlock()
		return nil, ErrOffline
	}
	r.pending[id] = p
	r.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, r.config.StreamTimeout)
	defer cancel()
	// giveUp withdraws the offer; a stream claimed meanwhile is closed.
	giveUp := func(err error) (*Stream, error) {
		r.mu.Lock()
		_, open := r.pending[id]
		delete(r.pending, id)
		r.mu.Unlock()
		if !open {
			select {
			case s := <-p.ch:
				if s != nil {
					s.Close()
				}
			default:
			}
		}
		return nil, err
	}
	attach := agentproto.Frame{Type: "attach", Name: bound.Name, Stream: id, Session: bound.Session, ShellID: bound.ID, Server: bound.Server}
	owner.apply(&attach)
	if _, err := r.request(ctx, machine, attach); err != nil {
		return giveUp(err)
	}
	select {
	case s := <-p.ch:
		if s == nil {
			return nil, ErrOffline
		}
		return s, nil
	case <-ctx.Done():
		return giveUp(ErrOffline)
	}
}

// ClaimStream binds the agent's verified stream connection to the stream id
// the hub offered that same machine. Each id is claimed once, and none while
// killed or shut down.
func (r *Registry) ClaimStream(machine, id string, conn StreamConn) (*Stream, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.pending[id]
	if r.stoppedLocked() || p == nil || p.machine != machine {
		return nil, ErrForbidden
	}
	delete(r.pending, id)
	ctx, cancel := context.WithCancel(context.Background())
	s := &Stream{registry: r, machine: machine, conn: conn, ctx: ctx, cancel: cancel, done: make(chan struct{})}
	r.streams[s] = struct{}{}
	p.ch <- s
	return s, nil
}

// Stream is one attached shell on an agent. It is the browser socket's
// terminal (wsterm.Terminal): input and resizes go to the agent, its binary
// frames come back as output, and Close ends the agent's stream.
type Stream struct {
	// Touch, set before use, runs on every input and resize (session
	// activity) and reports whether the session is still live. Once it is
	// not, nothing more reaches the agent and the stream ends (R133-1).
	Touch    func() bool
	registry *Registry
	machine  string
	conn     StreamConn
	ctx      context.Context
	cancel   context.CancelFunc
	buf      []byte
	once     sync.Once
	done     chan struct{}
	// reading is set while a Read waits on the agent, where its pongs are
	// read; frames counts what the agent has sent (gateway-1).
	reading atomic.Bool
	frames  atomic.Uint64
	// progress is marked by each frame read from the agent and each pong
	// (review 184 F1); each input or resize write that completes is recorded
	// as flowing output, which is not progress. allowance, when set (tests),
	// replaces liveness.Allowance.
	progress  liveness.Progress
	allowance time.Duration
	// received counts the agent's output bytes read (Read only);
	// delivered those the bridge has written on (Delivered only); ackedSent
	// is the last ack sent to the agent (FT2b).
	received, delivered int64
	ackedSent           atomic.Int64
	// writeTimeout, when set (tests), replaces WriteTimeout.
	writeTimeout time.Duration
}

// WriteTimeout bounds every write on an agent stream, as the agent bounds
// its own (review 201 F2): a write the agent has not taken in that time
// ends the stream as a disconnect, so a paste into a silent agent can never
// hold the socket, and the acks queued behind it, for good.
const WriteTimeout = 10 * time.Second

// write sends one frame within the write timeout; a failure ends the stream.
func (s *Stream) write(kind websocket.MessageType, b []byte) error {
	limit := s.writeTimeout
	if limit == 0 {
		limit = WriteTimeout
	}
	ctx, cancel := context.WithTimeout(s.ctx, limit)
	defer cancel()
	if err := s.conn.Write(ctx, kind, b); err != nil {
		s.Close()
		return err
	}
	return nil
}

func (s *Stream) Done() <-chan struct{} { return s.done }

// Delivered is called by the bridge with the bytes of this stream's output it
// has written on to the phone. Once 64 KiB or more have gone out since the
// last ack, the hub acks the agent with the cumulative count (FT2b), so the
// agent, which keeps at most Window unacked, sends on.
func (s *Stream) Delivered(n int) {
	s.delivered += int64(n)
	if s.delivered-s.ackedSent.Load() < AckStep {
		return
	}
	// Recorded before the write: the agent may send on as soon as it reads
	// the ack, and Read must allow for that.
	s.ackedSent.Store(s.delivered)
	_ = s.write(websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ack", Bytes: uint64(s.delivered)}))
}

// SetAllowance sets the pong allowance before Heartbeat starts; zero keeps
// liveness.Allowance.
func (s *Stream) SetAllowance(d time.Duration) { s.allowance = d }

// live records input on the session; false ends the stream unwritten.
func (s *Stream) live() bool {
	if s.Touch == nil || s.Touch() {
		return true
	}
	s.Close()
	return false
}

// Read is called by one reader at a time (the bridge's output loop).
func (s *Stream) Read(b []byte) (int, error) {
	for len(s.buf) == 0 {
		s.reading.Store(true)
		kind, data, err := s.conn.Read(s.ctx)
		s.reading.Store(false)
		if err != nil {
			s.Close()
			return 0, io.EOF
		}
		if kind != websocket.MessageBinary {
			s.Close()
			return 0, errors.New("agents: text frame on a stream")
		}
		s.frames.Add(1)
		s.progress.Mark()
		// The agent keeps at most Window beyond the last ack; one that
		// runs further ahead ends the stream (FT2b).
		s.received += int64(len(data))
		if s.received-s.ackedSent.Load() > Window {
			s.Close()
			return 0, errors.New("agents: the agent ran past its window")
		}
		s.buf = data
	}
	n := copy(b, s.buf)
	s.buf = s.buf[n:]
	return n, nil
}

func (s *Stream) Write(b []byte) (int, error) {
	if !s.live() {
		return 0, ErrSessionEnded
	}
	if err := s.write(websocket.MessageBinary, b); err != nil {
		return 0, err
	}
	s.progress.Wrote()
	return len(b), nil
}

func (s *Stream) Resize(rows, cols uint16) error {
	if !s.live() {
		return ErrSessionEnded
	}
	if err := s.write(websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "resize", Rows: rows, Cols: cols})); err != nil {
		return err
	}
	s.progress.Wrote()
	return nil
}

// heartbeatGapHook, a test seam, runs in Heartbeat between its loads of the
// frame count and the reading flag.
var heartbeatGapHook atomic.Pointer[func()]

const (
	// Window is the most stream output an agent sends beyond the hub's
	// last ack, and AckStep how much the hub lets go out on to the phone
	// before it acks again (FT2b, review 198 F1).
	Window  = 256 << 10
	AckStep = 64 << 10
)

// Heartbeat pings the agent once it has sent nothing (no frame, no pong) for
// a whole interval, until the stream ends. Input and resize writes that
// complete are not proof the agent is there (review 184 F1). A pong later
// than within means the agent is gone although its transport looks open
// (gateway-1): the stream ends as a disconnect would. While input is flowing
// to the agent the pong may take up to the allowance, since the ping waits
// behind a paste to a slow but healthy agent (review 184 F2,
// liveness.Progress.Ping). Any other failed ping ends the stream too; the
// heartbeat never returns while the stream is live.
//
// The pong is read only while the bridge's output loop waits in Read. While
// that loop is busy writing to a slow browser nothing reads this socket, so
// no ping is sent; and a late pong with output read meanwhile proves the agent
// alive.
func (s *Stream) Heartbeat(ping func(context.Context) error, every, within time.Duration) {
	for {
		if !s.progress.Quiet(s.done, every) {
			return
		}
		// The count is taken before the flag (review 178 F4): a frame that a
		// Read takes after the count moves it past n, so a late pong spares
		// the stream while that Read is busy writing to a slow browser.
		n := s.frames.Load()
		if hook := heartbeatGapHook.Load(); hook != nil {
			(*hook)()
		}
		if !s.reading.Load() {
			continue
		}
		allowance := s.allowance
		if allowance == 0 {
			allowance = liveness.Allowance
		}
		late, err := s.progress.Ping(s.ctx, ping, every, within, allowance)
		if err == nil || late && s.frames.Load() != n {
			continue
		}
		s.Close()
		return
	}
}

// Close interrupts blocked reads and writes and closes the transport at once.
func (s *Stream) Close() error {
	s.once.Do(func() {
		s.cancel()
		_ = s.conn.CloseNow()
		s.registry.mu.Lock()
		delete(s.registry.streams, s)
		s.registry.mu.Unlock()
		close(s.done)
	})
	return nil
}

// Challenge is 32 fresh random bytes.
func Challenge() ([]byte, error) {
	b := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return nil, err
	}
	return b, nil
}
