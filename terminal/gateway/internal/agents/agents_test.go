package agents

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

const hubOrigin = "https://hub.invalid:8443"

type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type saver struct {
	mu   sync.Mutex
	last []byte
	n    int
	fail bool
}

func (s *saver) save(b []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fail {
		return errors.New("disk full")
	}
	s.last = append([]byte(nil), b...)
	s.n++
	return nil
}

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func newRegistry(t *testing.T, c Config) (*Registry, *clock, *saver) {
	t.Helper()
	clk := &clock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	s := &saver{}
	if c.Origin == "" {
		c.Origin = hubOrigin
	}
	if c.Hub == "" {
		c.Hub = "hub"
	}
	c.Now = clk.Now
	if c.Save == nil {
		c.Save = s.save
	}
	r, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	return r, clk, s
}

func signFor(t *testing.T, k *ecdsa.PrivateKey, p agentproto.Purpose, machine string, ch []byte, stream string) []byte {
	t.Helper()
	m, err := agentproto.Message(p, hubOrigin, machine, ch, stream)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := agentproto.Sign(k, m)
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

func enroll(t *testing.T, r *Registry, machine string, k *ecdsa.PrivateKey) {
	t.Helper()
	code, err := r.NewCode()
	if err != nil {
		t.Fatal(err)
	}
	ch, err := r.BeginEnroll(code, machine, agentproto.MarshalPublic(&k.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, machine, ch, "")); err != nil {
		t.Fatal(err)
	}
}

func TestCodes(t *testing.T) {
	r, clk, _ := newRegistry(t, Config{})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	code, err := r.NewCode()
	if err != nil || !regexp.MustCompile(`^[0-9]{8}$`).MatchString(code) {
		t.Fatalf("code %q %v", code, err)
	}
	// One live code at a time: a new code replaces the old one.
	next, _ := r.NewCode()
	if _, err := r.BeginEnroll(code, "alpha", pub); code != next && !errors.Is(err, ErrForbidden) {
		t.Fatal("replaced code accepted", err)
	}
	// Four wrong attempts leave the code usable; the fifth burns it.
	r2, _, _ := newRegistry(t, Config{})
	good, _ := r2.NewCode()
	wrong := "00000000"
	if wrong == good {
		wrong = "00000001"
	}
	for range 4 {
		if _, err := r2.BeginEnroll(wrong, "alpha", pub); !errors.Is(err, ErrForbidden) {
			t.Fatal("wrong code", err)
		}
	}
	if _, err := r2.BeginEnroll(good, "alpha", pub); err != nil {
		t.Fatal("code burned before the fifth failure", err)
	}
	r3, _, _ := newRegistry(t, Config{})
	good, _ = r3.NewCode()
	for range 5 {
		r3.BeginEnroll(wrong, "alpha", pub)
	}
	if _, err := r3.BeginEnroll(good, "alpha", pub); !errors.Is(err, ErrForbidden) {
		t.Fatal("code survived five failures", err)
	}
	// Ten minutes, then gone.
	code, _ = r.NewCode()
	clk.add(10 * time.Minute)
	if _, err := r.BeginEnroll(code, "alpha", pub); !errors.Is(err, ErrForbidden) {
		t.Fatal("expired code accepted", err)
	}
	code, _ = r.NewCode()
	clk.add(10*time.Minute - time.Second)
	if _, err := r.BeginEnroll(code, "alpha", pub); err != nil {
		t.Fatal("live code refused", err)
	}
	// Single use.
	if _, err := r.BeginEnroll(code, "alpha", pub); !errors.Is(err, ErrForbidden) {
		t.Fatal("code reused", err)
	}
	// No code at all.
	if _, err := r.BeginEnroll("12345678", "alpha", pub); !errors.Is(err, ErrForbidden) {
		t.Fatal("enrollment without a code", err)
	}
}

func TestEnrollment(t *testing.T) {
	r, _, s := newRegistry(t, Config{})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	code, _ := r.NewCode()
	ch, err := r.BeginEnroll(code, "alpha", pub)
	if err != nil || len(ch) != 32 {
		t.Fatal(len(ch), err)
	}
	if len(r.Machines()) != 0 {
		t.Fatal("enrolled before finish")
	}
	sig := signFor(t, k, agentproto.Enroll, "alpha", ch, "")
	if err := r.FinishEnroll(ch, sig); err != nil {
		t.Fatal(err)
	}
	if m := r.Machines(); len(m) != 1 || m[0] != (Machine{Name: "alpha"}) {
		t.Fatal(m)
	}
	if s.n != 1 || !bytes.Contains(s.last, []byte(`"alpha"`)) {
		t.Fatal("not saved", s.n, string(s.last))
	}
	// The challenge is single use.
	if err := r.FinishEnroll(ch, sig); !errors.Is(err, ErrForbidden) {
		t.Fatal("replayed challenge", err)
	}
	if !r.Verify(agentproto.Connect, "alpha", ch, "", signFor(t, k, agentproto.Connect, "alpha", ch, "")) {
		t.Fatal("enrolled key not verified")
	}
	if r.Verify(agentproto.Connect, "alpha", ch, "", signFor(t, k, agentproto.Enroll, "alpha", ch, "")) {
		t.Fatal("signature for another purpose verified")
	}
	if r.Verify(agentproto.Connect, "beta", ch, "", signFor(t, k, agentproto.Connect, "beta", ch, "")) {
		t.Fatal("unknown machine verified")
	}
	if r.Verify(agentproto.Connect, "alpha", ch, "", signFor(t, newKey(t), agentproto.Connect, "alpha", ch, "")) {
		t.Fatal("another key verified")
	}
}

func TestEnrollmentRefusals(t *testing.T) {
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	// Malformed input is refused before the code is checked, so it costs no attempt.
	r, clk, _ := newRegistry(t, Config{Hub: "Hub-1"})
	code, _ := r.NewCode()
	for _, bad := range []struct {
		machine string
		key     []byte
	}{{"al pha", pub}, {"", pub}, {strings.Repeat("a", 25), pub}, {"alpha", pub[:64]}, {"alpha", append([]byte{5}, pub[1:]...)}} {
		for range 6 {
			if _, err := r.BeginEnroll(code, bad.machine, bad.key); !errors.Is(err, ErrBadRequest) {
				t.Fatalf("%q: %v", bad.machine, err)
			}
		}
	}
	// The hub's own name, in any case, is refused.
	for _, name := range []string{"Hub-1", "hub-1"} {
		code, _ = r.NewCode()
		if _, err := r.BeginEnroll(code, name, pub); !errors.Is(err, ErrForbidden) {
			t.Fatal("hub name", name, err)
		}
	}
	enroll(t, r, "alpha", k)
	// A machine name already enrolled, in any case, and a key already enrolled.
	for _, c := range []struct {
		name string
		key  []byte
	}{{"alpha", agentproto.MarshalPublic(&newKey(t).PublicKey)}, {"ALPHA", agentproto.MarshalPublic(&newKey(t).PublicKey)}, {"beta", pub}} {
		code, _ = r.NewCode()
		if _, err := r.BeginEnroll(code, c.name, c.key); !errors.Is(err, ErrForbidden) {
			t.Fatal("duplicate", c.name, err)
		}
	}
	// Bad signatures: another key, another purpose, another machine; each burns the challenge.
	k2 := newKey(t)
	for _, sig := range []func(ch []byte) []byte{
		func(ch []byte) []byte { return signFor(t, newKey(t), agentproto.Enroll, "beta", ch, "") },
		func(ch []byte) []byte { return signFor(t, k2, agentproto.Connect, "beta", ch, "") },
		func(ch []byte) []byte { return signFor(t, k2, agentproto.Enroll, "gamma", ch, "") },
		func(ch []byte) []byte { return []byte("junk") },
	} {
		code, _ = r.NewCode()
		ch, err := r.BeginEnroll(code, "beta", agentproto.MarshalPublic(&k2.PublicKey))
		if err != nil {
			t.Fatal(err)
		}
		if err := r.FinishEnroll(ch, sig(ch)); !errors.Is(err, ErrForbidden) {
			t.Fatal("bad signature accepted", err)
		}
		if err := r.FinishEnroll(ch, signFor(t, k2, agentproto.Enroll, "beta", ch, "")); !errors.Is(err, ErrForbidden) {
			t.Fatal("challenge survived a failed finish", err)
		}
	}
	// A wrong challenge, and an expired one.
	code, _ = r.NewCode()
	ch, _ := r.BeginEnroll(code, "beta", agentproto.MarshalPublic(&k2.PublicKey))
	other := bytes.Clone(ch)
	other[0] ^= 1
	if err := r.FinishEnroll(other, signFor(t, k2, agentproto.Enroll, "beta", other, "")); !errors.Is(err, ErrForbidden) {
		t.Fatal("wrong challenge", err)
	}
	code, _ = r.NewCode()
	ch, _ = r.BeginEnroll(code, "beta", agentproto.MarshalPublic(&k2.PublicKey))
	clk.add(ChallengeTTL)
	if err := r.FinishEnroll(ch, signFor(t, k2, agentproto.Enroll, "beta", ch, "")); !errors.Is(err, ErrForbidden) {
		t.Fatal("expired challenge", err)
	}
	if len(r.Machines()) != 1 {
		t.Fatal("refused enrollment added an agent", r.Machines())
	}
}

func TestEnrollmentNotSavedIsRefused(t *testing.T) {
	r, _, s := newRegistry(t, Config{})
	s.fail = true
	k := newKey(t)
	code, _ := r.NewCode()
	ch, _ := r.BeginEnroll(code, "alpha", agentproto.MarshalPublic(&k.PublicKey))
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, "alpha", ch, "")); !errors.Is(err, ErrOffline) {
		t.Fatal("unsaved enrollment accepted", err)
	}
	if len(r.Machines()) != 0 {
		t.Fatal("unsaved agent kept")
	}
}

func TestPersistence(t *testing.T) {
	r, _, s := newRegistry(t, Config{})
	ka, kb := newKey(t), newKey(t)
	enroll(t, r, "beta", kb)
	enroll(t, r, "alpha", ka)
	saved := bytes.Clone(s.last)
	back, _, s2 := newRegistry(t, Config{Saved: saved})
	if m := back.Machines(); len(m) != 2 || m[0].Name != "alpha" || m[1].Name != "beta" {
		t.Fatal(m)
	}
	ch := make([]byte, 32)
	if !back.Verify(agentproto.Connect, "alpha", ch, "", signFor(t, ka, agentproto.Connect, "alpha", ch, "")) {
		t.Fatal("restored key")
	}
	// Deterministic: the same agents enrolled in another order give the same bytes.
	other, _, s3 := newRegistry(t, Config{})
	enroll(t, other, "alpha", ka)
	enroll(t, other, "beta", kb)
	if !bytes.Equal(s3.last, saved) {
		t.Fatal("encoding not deterministic", string(s3.last), string(saved))
	}
	// Loading does not write.
	if s2.n != 0 {
		t.Fatal("load wrote the file")
	}
	pa := agentproto.MarshalPublic(&ka.PublicKey)
	good := `{"version":1,"agents":[{"machine":"alpha","publicKey":"` + b64(pa) + `"}]}`
	for name, bad := range map[string]string{
		"empty":         ``,
		"trailing":      good + `]`,
		"two objects":   good + `{}`,
		"unknown":       `{"version":1,"agents":[],"x":1}`,
		"version":       `{"version":2,"agents":[]}`,
		"no version":    `{"agents":[]}`,
		"bad name":      `{"version":1,"agents":[{"machine":"a b","publicKey":"` + b64(pa) + `"}]}`,
		"hub name":      `{"version":1,"agents":[{"machine":"HUB","publicKey":"` + b64(pa) + `"}]}`,
		"duplicate":     `{"version":1,"agents":[{"machine":"alpha","publicKey":"` + b64(pa) + `"},{"machine":"Alpha","publicKey":"` + b64(agentproto.MarshalPublic(&kb.PublicKey)) + `"}]}`,
		"duplicate key": `{"version":1,"agents":[{"machine":"alpha","publicKey":"` + b64(pa) + `"},{"machine":"beta","publicKey":"` + b64(pa) + `"}]}`,
		"bad key":       `{"version":1,"agents":[{"machine":"alpha","publicKey":"` + b64(pa[:64]) + `"}]}`,
		"null agents":   `{"version":1,"agents":null}`,
		"agent fields":  `{"version":1,"agents":[{"machine":"alpha","publicKey":"` + b64(pa) + `","x":1}]}`,
	} {
		if _, err := New(Config{Origin: hubOrigin, Hub: "hub", Saved: []byte(bad)}); err == nil {
			t.Fatal("damaged file loaded:", name)
		}
	}
	if _, err := New(Config{Origin: hubOrigin, Hub: "hub", Saved: []byte(good)}); err != nil {
		t.Fatal("good file refused", err)
	}
}

func TestConfig(t *testing.T) {
	for _, c := range []Config{{Origin: "", Hub: "hub"}, {Origin: "http://hub.invalid", Hub: "hub"}, {Origin: hubOrigin, Hub: ""}, {Origin: hubOrigin + "/x", Hub: "hub"}} {
		if _, err := New(c); err == nil {
			t.Fatal("bad config accepted", c)
		}
	}
	r, _, _ := newRegistry(t, Config{})
	if r.Origin() != hubOrigin || r.Hub() != "hub" {
		t.Fatal(r.Origin(), r.Hub())
	}
}

// fakeLink is the agent's end of a connection, driven by the test.
type fakeLink struct {
	mu      sync.Mutex
	sent    []agentproto.Frame
	sentCh  chan agentproto.Frame
	hungup  chan struct{}
	hangups int
}

func newFakeLink() *fakeLink {
	return &fakeLink{sentCh: make(chan agentproto.Frame, 64), hungup: make(chan struct{}, 4)}
}
func (f *fakeLink) send(_ context.Context, b []byte) error {
	fr, err := agentproto.Decode(b)
	if err != nil {
		return err
	}
	f.mu.Lock()
	f.sent = append(f.sent, fr)
	f.mu.Unlock()
	f.sentCh <- fr
	return nil
}
func (f *fakeLink) hangup() {
	f.mu.Lock()
	f.hangups++
	f.mu.Unlock()
	f.hungup <- struct{}{}
}
func (f *fakeLink) next(t *testing.T) agentproto.Frame {
	t.Helper()
	select {
	case fr := <-f.sentCh:
		return fr
	case <-time.After(5 * time.Second):
		t.Fatal("no request sent")
	}
	return agentproto.Frame{}
}

// connectAs answers a fresh challenge with k's connect signature.
func connectAs(t *testing.T, r *Registry, machine string, k *ecdsa.PrivateKey, f *fakeLink) (*Link, error) {
	t.Helper()
	ch, _ := Challenge()
	return r.Connect(machine, ch, signFor(t, k, agentproto.Connect, machine, ch, ""), f.send, f.hangup)
}

// connected enrolls "alpha" and connects it; the key is kept for reconnecting.
func connected(t *testing.T, timeout time.Duration) (*Registry, *Link, *fakeLink) {
	t.Helper()
	r, l, f, _ := connectedKey(t, timeout)
	return r, l, f
}

func connectedKey(t *testing.T, timeout time.Duration) (*Registry, *Link, *fakeLink, *ecdsa.PrivateKey) {
	t.Helper()
	r, _, _ := newRegistry(t, Config{RequestTimeout: timeout, StreamTimeout: timeout})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	l, err := connectAs(t, r, "alpha", k, f)
	if err != nil {
		t.Fatal(err)
	}
	return r, l, f, k
}

func TestRequests(t *testing.T) {
	r, _, _ := newRegistry(t, Config{})
	if _, err := connectAs(t, r, "alpha", newKey(t), newFakeLink()); !errors.Is(err, ErrForbidden) {
		t.Fatal("unknown machine connected", err)
	}
	enroll(t, r, "alpha", newKey(t))
	if _, err := r.List(context.Background(), "alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal("offline machine", err)
	}
	if _, err := r.List(context.Background(), "nobody"); !errors.Is(err, ErrOffline) {
		t.Fatal("unknown machine", err)
	}
	r, l, f := connected(t, 5*time.Second)
	if m := r.Machines(); len(m) != 1 || !m[0].Online {
		t.Fatal("online", m)
	}
	type out struct {
		shells []agentproto.Shell
		err    error
	}
	done := make(chan out, 1)
	go func() { s, e := r.List(context.Background(), "alpha"); done <- out{s, e} }()
	req := f.next(t)
	if req.Type != "list" || req.ID == "" {
		t.Fatal(req)
	}
	// A reply for an unknown id is ignored; a frame of another type ends the link.
	if !l.Deliver(agentproto.Frame{Type: "result", ID: "nope"}) {
		t.Fatal("late reply ended the link")
	}
	// FT2: shells carry ids (shellid_ft2_test.go drops those without).
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{{Name: "lab-term-1", ID: "id-of-lab-term-1", Attached: true, Session: "$1", Server: "4242"}, {Name: "other", ID: "id-of-other-shell", Session: "$2", Server: "4242"}}})
	got := <-done
	if got.err != nil || len(got.shells) != 1 || got.shells[0] != (agentproto.Shell{Name: "lab-term-1", ID: "id-of-lab-term-1", Attached: true, Session: "$1", Server: "4242"}) {
		t.Fatal("list", got)
	}
	// Errors from the agent map to the contract's.
	for code, want := range map[string]error{"not_found": ErrNotFound, "limit": ErrLimit, "bad_request": ErrBadRequest, "unavailable": ErrOffline, "other": ErrOffline} {
		e := make(chan error, 1)
		go func() { e <- r.End(context.Background(), "alpha", "lab-term-1") }()
		req := f.next(t)
		if req.Type != "end" || req.Name != "lab-term-1" {
			t.Fatal(req)
		}
		l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Error: code})
		if err := <-e; !errors.Is(err, want) {
			t.Fatal(code, err)
		}
	}
	// Create: the agent's chosen name must be a lab-term name, and the asked name if one was asked.
	for _, c := range []struct {
		ask, reply string
		ok         bool
	}{{"", "lab-term-3", true}, {"lab-term-x", "lab-term-x", true}, {"", "evil", false}, {"lab-term-x", "lab-term-y", false}} {
		type res struct {
			name string
			err  error
		}
		e := make(chan res, 1)
		go func() { n, err := r.Create(context.Background(), "alpha", c.ask); e <- res{n, err} }()
		req := f.next(t)
		if req.Type != "create" || req.Name != c.ask {
			t.Fatal(req)
		}
		l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Name: c.reply, ShellID: "id-of-a-new-shell"}) // FT2
		got := <-e
		if c.ok != (got.err == nil) || c.ok && got.name != c.reply {
			t.Fatal("create", c, got)
		}
	}
	// Names are checked before anything is sent.
	if _, err := r.Create(context.Background(), "alpha", "bad"); !errors.Is(err, ErrBadRequest) {
		t.Fatal(err)
	}
	if err := r.End(context.Background(), "alpha", "bad"); !errors.Is(err, ErrBadRequest) {
		t.Fatal(err)
	}
	// Exists asks for the list.
	e := make(chan bool, 1)
	go func() { ok, _ := r.Exists(context.Background(), "alpha", "lab-term-2"); e <- ok }()
	req = f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{{Name: "lab-term-2", ID: "id-of-lab-term-2", Session: "$2", Server: "4242"}}})
	if !<-e {
		t.Fatal("exists")
	}
	if l.Deliver(agentproto.Frame{Type: "list", ID: "1"}) {
		t.Fatal("agent may only send results")
	}
}

func TestRequestTimeoutAndCap(t *testing.T) {
	r, _, f := connected(t, 150*time.Millisecond)
	start := time.Now()
	if _, err := r.List(context.Background(), "alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal("timeout", err)
	}
	if time.Since(start) < 100*time.Millisecond {
		t.Fatal("timed out early")
	}
	f.next(t)
	r, _, f = connected(t, 2*time.Second)
	var wg sync.WaitGroup
	for range MaxInFlight {
		wg.Add(1)
		go func() { defer wg.Done(); r.List(context.Background(), "alpha") }()
	}
	for range MaxInFlight {
		f.next(t)
	}
	if _, err := r.List(context.Background(), "alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal("in-flight cap", err)
	}
	wg.Wait()
}

func TestReplacedConnection(t *testing.T) {
	r, old, f1, k := connectedKey(t, 5*time.Second)
	e := make(chan error, 1)
	go func() { _, err := r.List(context.Background(), "alpha"); e <- err }()
	f1.next(t)
	f2 := newFakeLink()
	l2, err := connectAs(t, r, "alpha", k, f2)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-f1.hungup:
	case <-time.After(time.Second):
		t.Fatal("older connection kept")
	}
	if err := <-e; !errors.Is(err, ErrOffline) {
		t.Fatal("request on the replaced link", err)
	}
	select {
	case <-old.Done():
	default:
		t.Fatal("old link not done")
	}
	// The old link closing later must not take the new one offline.
	old.Close()
	if m := r.Machines(); !m[0].Online {
		t.Fatal("new link dropped")
	}
	go func() { _, err := r.List(context.Background(), "alpha"); e <- err }()
	req := f2.next(t)
	l2.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := <-e; err != nil {
		t.Fatal(err)
	}
	l2.Close()
	if m := r.Machines(); m[0].Online {
		t.Fatal("closed link still online")
	}
}

func TestRemove(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	if err := r.Remove("nobody"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err := r.Remove("bad name"); !errors.Is(err, ErrBadRequest) {
		t.Fatal(err)
	}
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-f.hungup:
	case <-time.After(time.Second):
		t.Fatal("removed agent's connection kept")
	}
	select {
	case <-l.Done():
	default:
		t.Fatal("link not done")
	}
	if len(r.Machines()) != 0 {
		t.Fatal("still listed")
	}
	// It may enroll again after removal.
	enroll(t, r, "alpha", newKey(t))
}

// fakeStream is the agent's end of a stream WebSocket.
type fakeStream struct {
	toHub   chan []byte
	fromHub chan wsFrame
	closed  chan struct{}
	once    sync.Once
}
type wsFrame struct {
	kind websocket.MessageType
	data []byte
}

func newFakeStream() *fakeStream {
	return &fakeStream{toHub: make(chan []byte, 8), fromHub: make(chan wsFrame, 8), closed: make(chan struct{})}
}
func (s *fakeStream) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	select {
	case b := <-s.toHub:
		if b == nil {
			return websocket.MessageText, []byte(`{"type":"resize","rows":1,"cols":1}`), nil
		}
		return websocket.MessageBinary, b, nil
	case <-s.closed:
		return 0, nil, io.EOF
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	}
}
func (s *fakeStream) Write(ctx context.Context, k websocket.MessageType, b []byte) error {
	select {
	case <-s.closed:
		return io.ErrClosedPipe
	default:
	}
	s.fromHub <- wsFrame{k, append([]byte(nil), b...)}
	return nil
}
func (s *fakeStream) CloseNow() error { s.once.Do(func() { close(s.closed) }); return nil }

func TestStreamRendezvous(t *testing.T) {
	r, l, f := connected(t, 2*time.Second)
	type res struct {
		s   *Stream
		err error
	}
	opened := make(chan res, 1)
	go func() {
		s, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
		opened <- res{s, err}
	}()
	req := f.next(t)
	if req.Type != "attach" || req.Name != "lab-term-1" || !agentproto.ValidStream(req.Stream) {
		t.Fatal(req)
	}
	if _, err := r.ClaimStream("beta", req.Stream, newFakeStream()); err == nil {
		t.Fatal("another machine claimed the stream")
	}
	if _, err := r.ClaimStream("alpha", "unknown-stream-0000", newFakeStream()); err == nil {
		t.Fatal("unknown stream claimed")
	}
	conn := newFakeStream()
	agentSide, err := r.ClaimStream("alpha", req.Stream, conn)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ClaimStream("alpha", req.Stream, newFakeStream()); err == nil {
		t.Fatal("stream claimed twice")
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	got := <-opened
	if got.err != nil || got.s != agentSide {
		t.Fatal(got)
	}
	s := got.s
	touched := 0
	s.Touch = func() bool { touched++; return true }
	if err := s.Resize(30, 100); err != nil {
		t.Fatal(err)
	}
	if fr := <-conn.fromHub; fr.kind != websocket.MessageText || string(fr.data) != `{"type":"resize","rows":30,"cols":100}` {
		t.Fatal("resize frame", fr.kind, string(fr.data))
	}
	if n, err := s.Write([]byte("ls\r")); n != 3 || err != nil {
		t.Fatal(n, err)
	}
	if fr := <-conn.fromHub; fr.kind != websocket.MessageBinary || string(fr.data) != "ls\r" {
		t.Fatal("input frame")
	}
	if touched != 2 {
		t.Fatal("input did not touch the session", touched)
	}
	conn.toHub <- []byte("hello world")
	buf := make([]byte, 5)
	if n, err := s.Read(buf); n != 5 || err != nil || string(buf) != "hello" {
		t.Fatal(n, err)
	}
	rest := make([]byte, 64)
	if n, err := s.Read(rest); err != nil || string(rest[:n]) != " world" {
		t.Fatal("rest", string(rest[:n]), err)
	}
	// A text frame from the agent breaks the protocol and ends the stream.
	conn.toHub <- nil
	if _, err := s.Read(rest); err == nil {
		t.Fatal("agent text frame accepted")
	}
	select {
	case <-s.Done():
	case <-time.After(time.Second):
		t.Fatal("stream not closed")
	}
	select {
	case <-conn.closed:
	default:
		t.Fatal("transport not closed")
	}
}

func TestStreamTimeoutsAndRemoval(t *testing.T) {
	// Not claimed within the stream timeout: refused, and a late claim fails.
	r, l, f := connected(t, 200*time.Millisecond)
	e := make(chan error, 1)
	go func() { _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1")); e <- err }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := <-e; !errors.Is(err, ErrOffline) {
		t.Fatal("unclaimed stream", err)
	}
	if _, err := r.ClaimStream("alpha", req.Stream, newFakeStream()); err == nil {
		t.Fatal("late claim accepted")
	}
	// The agent refuses the attach: the stream is never offered.
	go func() { _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-9", "$1")); e <- err }()
	req = f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Error: "not_found"})
	if err := <-e; !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := r.ClaimStream("alpha", req.Stream, newFakeStream()); err == nil {
		t.Fatal("refused stream claimed")
	}
	if _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("bad", "$1")); !errors.Is(err, ErrBadRequest) {
		t.Fatal(err)
	}
	// Removing the agent closes its live streams.
	r, l, f = connected(t, 2*time.Second)
	opened := make(chan *Stream, 1)
	go func() {
		s, _ := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
		opened <- s
	}()
	req = f.next(t)
	conn := newFakeStream()
	if _, err := r.ClaimStream("alpha", req.Stream, conn); err != nil {
		t.Fatal(err)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	s := <-opened
	if s == nil {
		t.Fatal("no stream")
	}
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-s.Done():
	case <-time.After(time.Second):
		t.Fatal("removed agent's stream kept")
	}
	if _, err := s.Read(make([]byte, 8)); err == nil {
		t.Fatal("read after close")
	}
	// CloseAll ends every connection and stream (the kill switch).
	r, _, f = connected(t, 2*time.Second)
	r.CloseAll()
	select {
	case <-f.hungup:
	case <-time.After(time.Second):
		t.Fatal("CloseAll kept the connection")
	}
}

func TestChallenge(t *testing.T) {
	a, err := Challenge()
	b, _ := Challenge()
	if err != nil || len(a) != 32 || bytes.Equal(a, b) {
		t.Fatal("challenge")
	}
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func TestExactNamesAndResultIDs(t *testing.T) {
	r, l, _, ka := connectedKey(t, time.Second)
	if _, err := connectAs(t, r, "ALPHA", ka, newFakeLink()); !errors.Is(err, ErrForbidden) {
		t.Fatal("another spelling connected", err)
	}
	ch := make([]byte, 32)
	k := newKey(t)
	enroll(t, r, "Beta", k)
	if r.Verify(agentproto.Connect, "beta", ch, "", signFor(t, k, agentproto.Connect, "beta", ch, "")) || !r.Verify(agentproto.Connect, "Beta", ch, "", signFor(t, k, agentproto.Connect, "Beta", ch, "")) {
		t.Fatal("names must match exactly")
	}
	// Verify is for connections and streams only, never an enrollment signature.
	if r.Verify(agentproto.Enroll, "Beta", ch, "", signFor(t, k, agentproto.Enroll, "Beta", ch, "")) {
		t.Fatal("enroll purpose verified")
	}
	if l.Deliver(agentproto.Frame{Type: "result"}) {
		t.Fatal("result without an id accepted")
	}
}

func TestRemovePersistsAndDropsOffers(t *testing.T) {
	r, _, s := newRegistry(t, Config{RequestTimeout: 2 * time.Second, StreamTimeout: 2 * time.Second})
	ka := newKey(t)
	enroll(t, r, "alpha", ka)
	enroll(t, r, "beta", newKey(t))
	f := newFakeLink()
	l, err := connectAs(t, r, "alpha", ka, f)
	if err != nil {
		t.Fatal(err)
	}
	go r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(s.last, []byte(`"alpha"`)) || !bytes.Contains(s.last, []byte(`"beta"`)) {
		t.Fatal("removal not saved", string(s.last))
	}
	if _, err := r.ClaimStream("alpha", req.Stream, newFakeStream()); err == nil {
		t.Fatal("a removed agent's offer was still open")
	}
}

func TestCloseAllEndsStreams(t *testing.T) {
	r, l, f := connected(t, 2*time.Second)
	opened := make(chan *Stream, 1)
	go func() {
		s, _ := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
		opened <- s
	}()
	req := f.next(t)
	conn := newFakeStream()
	if _, err := r.ClaimStream("alpha", req.Stream, conn); err != nil {
		t.Fatal(err)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	s := <-opened
	r.CloseAll()
	select {
	case <-s.Done():
	case <-time.After(time.Second):
		t.Fatal("CloseAll kept the stream")
	}
	select {
	case <-conn.closed:
	default:
		t.Fatal("transport open")
	}
}

// Review 145 F2: CloseAll wakes a browser socket waiting for its stream at
// once, instead of leaving it to the stream timeout.
func TestCloseAllWakesStreamWaiters(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	e := make(chan error, 1)
	go func() { _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1")); e <- err }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	r.CloseAll()
	select {
	case err := <-e:
		if !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("a pending stream waited out its timeout after CloseAll")
	}
}

// Review 145 F3: the kill switch (CloseAll) ends the enrollment window: a
// code or a challenge given out before it no longer enrolls.
func TestCloseAllEndsEnrollment(t *testing.T) {
	r, _, _ := newRegistry(t, Config{})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	code, _ := r.NewCode()
	r.CloseAll()
	if _, err := r.BeginEnroll(code, "alpha", pub); !errors.Is(err, ErrForbidden) {
		t.Fatal("a code from before the kill switch was accepted", err)
	}
	code, _ = r.NewCode()
	ch, err := r.BeginEnroll(code, "alpha", pub)
	if err != nil {
		t.Fatal(err)
	}
	r.CloseAll()
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, "alpha", ch, "")); !errors.Is(err, ErrForbidden) {
		t.Fatal("a challenge from before the kill switch enrolled", err)
	}
}

// Review 145 F4: a key that passed the connect check, then was removed while
// the machine enrolled again with a new key, can never take the machine's link.
func TestRemovedKeyCannotTakeOverLink(t *testing.T) {
	r, _, _ := newRegistry(t, Config{RequestTimeout: time.Second, StreamTimeout: time.Second})
	old := newKey(t)
	enroll(t, r, "alpha", old)
	ch, _ := Challenge()
	if !r.Verify(agentproto.Connect, "alpha", ch, "", signFor(t, old, agentproto.Connect, "alpha", ch, "")) {
		t.Fatal("old key not verified")
	}
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	fresh := newKey(t)
	enroll(t, r, "alpha", fresh)
	f2 := newFakeLink()
	if _, err := connectAs(t, r, "alpha", fresh, f2); err != nil {
		t.Fatal(err)
	}
	// The old key's connection reaches Connect only now.
	if _, err := r.Connect("alpha", ch, signFor(t, old, agentproto.Connect, "alpha", ch, ""), newFakeLink().send, func() {}); err == nil {
		t.Fatal("a removed key took over the re-enrolled machine's link")
	}
	select {
	case <-f2.hungup:
		t.Fatal("the new key's link was closed")
	default:
	}
}

// Connect verifies the signature itself, against the key enrolled now.
func TestConnectVerifiesSignature(t *testing.T) {
	r, _, _ := newRegistry(t, Config{})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	ch, _ := Challenge()
	for name, sig := range map[string][]byte{
		"other key":       signFor(t, newKey(t), agentproto.Connect, "alpha", ch, ""),
		"wrong purpose":   signFor(t, k, agentproto.Enroll, "alpha", ch, ""),
		"other challenge": signFor(t, k, agentproto.Connect, "alpha", make([]byte, 32), ""),
		"empty":           nil,
	} {
		if _, err := r.Connect("alpha", ch, sig, newFakeLink().send, func() {}); !errors.Is(err, ErrForbidden) {
			t.Fatal(name, err)
		}
	}
	if m := r.Machines(); m[0].Online {
		t.Fatal("refused connection online")
	}
	if _, err := r.Connect("alpha", ch, signFor(t, k, agentproto.Connect, "alpha", ch, ""), newFakeLink().send, func() {}); err != nil {
		t.Fatal(err)
	}
}

// While the kill switch is on nothing connects, claims, enrolls or opens.
func TestKilledRefusesEverything(t *testing.T) {
	var mu sync.Mutex
	killed := false
	r, _, _ := newRegistry(t, Config{RequestTimeout: 2 * time.Second, StreamTimeout: 2 * time.Second, Killed: func() bool { mu.Lock(); defer mu.Unlock(); return killed }})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	if _, err := connectAs(t, r, "alpha", k, f); err != nil {
		t.Fatal(err)
	}
	go r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
	req := f.next(t)
	code, _ := r.NewCode()
	mu.Lock()
	killed = true
	mu.Unlock()
	if _, err := r.ClaimStream("alpha", req.Stream, newFakeStream()); !errors.Is(err, ErrForbidden) {
		t.Fatal("claimed while killed", err)
	}
	if _, err := connectAs(t, r, "alpha", k, newFakeLink()); !errors.Is(err, ErrForbidden) {
		t.Fatal("connected while killed", err)
	}
	if _, err := r.NewCode(); err == nil {
		t.Fatal("code while killed")
	}
	if _, err := r.BeginEnroll(code, "beta", agentproto.MarshalPublic(&newKey(t).PublicKey)); !errors.Is(err, ErrForbidden) {
		t.Fatal("enrollment while killed", err)
	}
	if _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1")); !errors.Is(err, ErrOffline) {
		t.Fatal("stream offered while killed", err)
	}
	select {
	case fr := <-f.sentCh:
		t.Fatal("the agent was asked while killed", fr)
	default:
	}
	// Cleared: all of it works again.
	mu.Lock()
	killed = false
	mu.Unlock()
	if _, err := connectAs(t, r, "alpha", k, newFakeLink()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.NewCode(); err != nil {
		t.Fatal(err)
	}
}

// CloseAll cancels the handshake context and renews it; Shutdown is for good.
func TestShutdown(t *testing.T) {
	r, l, f, k := connectedKey(t, 2*time.Second)
	first := r.Context()
	r.CloseAll()
	if first.Err() == nil || r.Context().Err() != nil || r.Closed() {
		t.Fatal("CloseAll epoch")
	}
	select {
	case <-l.Done():
	default:
		t.Fatal("link kept")
	}
	<-f.hungup
	r.Shutdown()
	if !r.Closed() || r.Context().Err() == nil {
		t.Fatal("Shutdown not for good")
	}
	if _, err := connectAs(t, r, "alpha", k, newFakeLink()); !errors.Is(err, ErrForbidden) {
		t.Fatal("connected after Shutdown", err)
	}
	if _, err := r.ClaimStream("alpha", "unknown-stream-0000", newFakeStream()); err == nil {
		t.Fatal("claimed after Shutdown")
	}
	if _, err := r.NewCode(); err == nil {
		t.Fatal("code after Shutdown")
	}
	if _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1")); !errors.Is(err, ErrOffline) {
		t.Fatal("stream after Shutdown", err)
	}
	r.CloseAll()
	if r.Context().Err() == nil {
		t.Fatal("CloseAll reopened after Shutdown")
	}
}

// Removing an agent wakes a socket waiting for one of its streams.
func TestRemoveWakesStreamWaiters(t *testing.T) {
	r, l, f := connected(t, 5*time.Second)
	e := make(chan error, 1)
	go func() { _, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1")); e <- err }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-e:
		if !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("a pending stream waited out its timeout after Remove")
	}
}

// Review 148 B1-B3: between the kill switch turning on and CloseAll, nothing
// may enroll, no request may reach an agent, and a handshake context handed
// out while killed is already cancelled.
func TestKilledRefusesFinishRequestsAndContext(t *testing.T) {
	var mu sync.Mutex
	killed := false
	setKilled := func(v bool) { mu.Lock(); killed = v; mu.Unlock() }
	r, _, _ := newRegistry(t, Config{RequestTimeout: 2 * time.Second, StreamTimeout: 2 * time.Second, Killed: func() bool { mu.Lock(); defer mu.Unlock(); return killed }})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	if _, err := connectAs(t, r, "alpha", k, f); err != nil {
		t.Fatal(err)
	}
	kb := newKey(t)
	code, err := r.NewCode()
	if err != nil {
		t.Fatal(err)
	}
	ch, err := r.BeginEnroll(code, "beta", agentproto.MarshalPublic(&kb.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	setKilled(true) // the kill switch is on; CloseAll has not run yet
	if err := r.FinishEnroll(ch, signFor(t, kb, agentproto.Enroll, "beta", ch, "")); err == nil {
		t.Fatal("B1: an enrollment finished while killed")
	}
	for _, m := range r.Machines() {
		if m.Name == "beta" {
			t.Fatal("B1: beta enrolled while killed")
		}
	}
	ctx := context.Background()
	if _, err := r.Create(ctx, "alpha", "lab-term-2"); !errors.Is(err, ErrOffline) {
		t.Fatal("B2: create while killed", err)
	}
	if _, err := r.List(ctx, "alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal("B2: list while killed", err)
	}
	if err := r.End(ctx, "alpha", "lab-term-1"); !errors.Is(err, ErrOffline) {
		t.Fatal("B2: end while killed", err)
	}
	select {
	case fr := <-f.sentCh:
		t.Fatal("B2: the agent was asked while killed", fr)
	default:
	}
	if r.Context().Err() == nil {
		t.Fatal("B3: a live handshake context while killed, before CloseAll")
	}
	r.CloseAll()
	if r.Context().Err() == nil {
		t.Fatal("B3: a live handshake context while killed, after CloseAll")
	}
	setKilled(false)
	if r.Context().Err() != nil {
		t.Fatal("cleared: handshakes should run again")
	}
}

// Review 150 F1: a caller that gives up (a cancelled browser request) must not
// take a healthy agent offline: only a real write failure closes the link.
func TestCancelledCallerKeepsTheLink(t *testing.T) {
	r, _, _ := newRegistry(t, Config{RequestTimeout: 2 * time.Second})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	ch, _ := Challenge()
	// Like the WebSocket write, this send fails once its context is done.
	send := func(ctx context.Context, b []byte) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return f.send(ctx, b)
	}
	link, err := r.Connect("alpha", ch, signFor(t, k, agentproto.Connect, "alpha", ch, ""), send, f.hangup)
	if err != nil {
		t.Fatal(err)
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := r.List(gone, "alpha"); err == nil {
		t.Fatal("a cancelled caller got an answer")
	}
	select {
	case <-f.hungup:
		t.Fatal("a cancelled caller hung up the agent's link")
	default:
	}
	online := false
	for _, m := range r.Machines() {
		online = online || m.Name == "alpha" && m.Online
	}
	if !online {
		t.Fatal("alpha went offline because a caller gave up")
	}
	go func() {
		req := f.next(t)
		link.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{}})
	}()
	if _, err := r.List(context.Background(), "alpha"); err != nil {
		t.Fatal("the link no longer serves requests", err)
	}
}
