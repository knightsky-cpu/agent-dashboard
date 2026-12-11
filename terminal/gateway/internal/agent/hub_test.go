package agent

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// fakeHub is an in-process stand-in for the hub's /agent/* routes. It plays
// the hub's side of the protocol exactly and checks every agent message.
type fakeHub struct {
	t      *testing.T
	server *httptest.Server
	origin string

	mu        sync.Mutex
	code      string
	machine   string
	pending   map[string]*ecdsa.PublicKey // enroll challenge -> key
	enrolled  *ecdsa.PublicKey
	requests  []*http.Request
	enrollBad string // non-empty: /agent/enroll answers this raw body

	// connect: each verified control connection, after "ready" was sent.
	controls chan *hubConn
	// every hello frame as received, valid or not.
	hellos chan agentproto.Frame
	// stream: each verified stream connection.
	streams chan *hubStream
	// connectHook, when set, replaces the challenge/hello exchange.
	connectHook func(c *websocket.Conn, raw net.Conn, r *http.Request)
	// streamHook, when set, replaces the stream challenge exchange.
	streamHook func(c *websocket.Conn, raw net.Conn, r *http.Request)
	// refuseStreams makes /agent/stream answer 503.
	refuseStreams atomic.Bool
	// noOwners: send no owners frame after ready (PB).
	noOwners atomic.Bool
	// done ends every handler still holding a connection, at cleanup.
	done chan struct{}
}

type hubConn struct {
	c   *websocket.Conn
	raw net.Conn // the hub's transport, for frames the library would never send
	ctx context.Context
}

type hubStream struct {
	c     *websocket.Conn
	raw   net.Conn
	ctx   context.Context
	frame agentproto.Frame
	// got and acked count the output streamRead took and acked, as the
	// hub acks it every 64 KiB (FT2b).
	got, acked int64
}

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener; the lead must run the fake-hub tests")
	}
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func startHub(t *testing.T) *fakeHub {
	t.Helper()
	return startHubWith(t, hubOpts{})
}

// hubOpts change a fake hub before it starts, so no handler races the change.
type hubOpts struct {
	origin string                          // the hub's origin, when not its own URL
	wrap   func(http.Handler) http.Handler // wraps the hub's routes
	h2     bool                            // serve HTTP/2 as well
	// buffers, when set, fixes both socket buffers of every accepted
	// connection from the start (which turns off the system's autotuning).
	buffers int
}

func startHubWith(t *testing.T, o hubOpts) *fakeHub {
	t.Helper()
	h := &fakeHub{t: t, code: "12345678", machine: "alpha", pending: map[string]*ecdsa.PublicKey{},
		controls: make(chan *hubConn, 8), hellos: make(chan agentproto.Frame, 8), streams: make(chan *hubStream, 8), done: make(chan struct{})}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /agent/enroll", h.enroll)
	mux.HandleFunc("POST /agent/enroll/finish", h.finish)
	mux.HandleFunc("GET /agent/connect", h.connect)
	mux.HandleFunc("GET /agent/stream", h.stream)
	var handler http.Handler = mux
	if o.wrap != nil {
		handler = o.wrap(mux)
	}
	l := listen(t)
	if o.buffers != 0 {
		l.Close()
		var err error
		if l, err = (&net.ListenConfig{Control: fix3Buffers(o.buffers)}).Listen(context.Background(), "tcp", "127.0.0.1:0"); err != nil {
			t.Fatal(err)
		}
	}
	h.origin = "https://" + l.Addr().String()
	if o.origin != "" {
		h.origin = o.origin
	}
	h.server = &httptest.Server{Listener: l, Config: &http.Server{Handler: handler}, EnableHTTP2: o.h2}
	h.server.StartTLS()
	t.Cleanup(h.server.Close)
	t.Cleanup(func() { close(h.done) }) // runs first: handlers return, then the server closes
	return h
}

func (h *fakeHub) config(k *ecdsa.PrivateKey) Config {
	return Config{Hub: h.origin, Machine: "alpha", Key: k, Client: h.server.Client()}
}

func (h *fakeHub) checkHeaders(w http.ResponseWriter, r *http.Request) bool {
	h.mu.Lock()
	h.requests = append(h.requests, r)
	h.mu.Unlock()
	if o := r.Header.Values("Origin"); len(o) != 1 || o[0] != h.origin {
		h.t.Errorf("%s: Origin %q, want exactly %q", r.URL.Path, o, h.origin)
		http.Error(w, "forbidden", http.StatusForbidden)
		return false
	}
	if r.Method == http.MethodPost && r.Header.Get("Content-Type") != "application/json" {
		h.t.Errorf("%s: Content-Type %q", r.URL.Path, r.Header.Get("Content-Type"))
		http.Error(w, "bad request", http.StatusBadRequest)
		return false
	}
	return true
}

func decodeStrict(r *http.Request, v any) error {
	d := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4096))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return errors.New("bad body")
	}
	if _, err := d.Token(); err != io.EOF {
		return errors.New("bad body")
	}
	return nil
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func unb64(s string) []byte {
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || b64(b) != s {
		return nil
	}
	return b
}

func (h *fakeHub) enroll(w http.ResponseWriter, r *http.Request) {
	if !h.checkHeaders(w, r) {
		return
	}
	var body struct {
		Code      string `json:"code"`
		Machine   string `json:"machine"`
		PublicKey string `json:"publicKey"`
	}
	if err := decodeStrict(r, &body); err != nil {
		h.t.Error("enroll body", err)
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if body.Code != h.code || body.Machine != h.machine {
		http.Error(w, `{"error":"forbidden"}`, http.StatusForbidden)
		return
	}
	pub, err := agentproto.PublicKey(unb64(body.PublicKey))
	if err != nil {
		h.t.Error("enroll public key", err)
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if h.enrollBad != "" {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(h.enrollBad))
		return
	}
	ch := make([]byte, 32)
	rand.Read(ch)
	h.pending[b64(ch)] = pub
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"challenge": b64(ch)})
}

func (h *fakeHub) finish(w http.ResponseWriter, r *http.Request) {
	if !h.checkHeaders(w, r) {
		return
	}
	var body struct {
		Challenge string `json:"challenge"`
		Signature string `json:"signature"`
	}
	if err := decodeStrict(r, &body); err != nil {
		h.t.Error("finish body", err)
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	pub := h.pending[body.Challenge]
	delete(h.pending, body.Challenge)
	msg, err := agentproto.Message(agentproto.Enroll, h.origin, h.machine, unb64(body.Challenge), "")
	if pub == nil || err != nil || !agentproto.Verify(pub, msg, unb64(body.Signature)) {
		h.t.Error("enroll signature does not verify")
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	h.enrolled = pub
	w.WriteHeader(http.StatusNoContent)
}

// captureWriter keeps the hijacked transport, so a test can play a hostile hub.
type captureWriter struct {
	http.ResponseWriter
	conn net.Conn
}

func (w *captureWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.conn = conn
	}
	return conn, rw, err
}

func (h *fakeHub) accept(w http.ResponseWriter, r *http.Request) (*websocket.Conn, net.Conn) {
	if !h.checkHeaders(w, r) {
		return nil, nil
	}
	cw := &captureWriter{ResponseWriter: w}
	c, err := websocket.Accept(cw, r, nil)
	if err != nil {
		h.t.Error("accept", err)
		return nil, nil
	}
	return c, cw.conn
}

// challenge sends a fresh challenge and reads the agent's one answer frame.
func challenge(ctx context.Context, c *websocket.Conn) ([]byte, agentproto.Frame, error) {
	ch := make([]byte, 32)
	rand.Read(ch)
	if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "challenge", Challenge: b64(ch)})); err != nil {
		return nil, agentproto.Frame{}, err
	}
	kind, b, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		return nil, agentproto.Frame{}, errors.New("no text answer")
	}
	f, err := agentproto.Decode(b)
	return ch, f, err
}

func (h *fakeHub) connect(w http.ResponseWriter, r *http.Request) {
	c, raw := h.accept(w, r)
	if c == nil {
		return
	}
	defer c.CloseNow()
	if h.connectHook != nil {
		h.connectHook(c, raw, r)
		<-h.done
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	ch, f, err := challenge(ctx, c)
	if err != nil {
		h.t.Error("hello", err)
		return
	}
	h.hellos <- f
	h.mu.Lock()
	pub := h.enrolled
	h.mu.Unlock()
	msg, err := agentproto.Message(agentproto.Connect, h.origin, h.machine, ch, "")
	if f.Type != "hello" || f.Machine != h.machine || pub == nil || err != nil || !agentproto.Verify(pub, msg, unb64(f.Signature)) {
		c.Close(websocket.StatusPolicyViolation, "")
		return
	}
	if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ready"})); err != nil {
		return
	}
	// PB: as the hub does after ready, the owners frame, which pins the
	// test owner's key on an agent that has none yet.
	if !h.noOwners.Load() {
		if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &agentproto.Owners{Keys: []agentproto.OwnerKey{ownerOf(testOwner())}, Endorsements: []agentproto.Endorsement{}}})); err != nil {
			return
		}
	}
	h.controls <- &hubConn{c: c, raw: raw, ctx: ctx}
	<-h.done // the test owns the connection until cleanup
}

func (h *fakeHub) stream(w http.ResponseWriter, r *http.Request) {
	if h.refuseStreams.Load() {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return
	}
	c, raw := h.accept(w, r)
	if c == nil {
		return
	}
	defer c.CloseNow()
	if h.streamHook != nil {
		h.streamHook(c, raw, r)
		<-h.done
		return
	}
	ctx := r.Context()
	ch, f, err := challenge(ctx, c)
	if err != nil {
		h.t.Error("stream answer", err)
		return
	}
	h.mu.Lock()
	pub := h.enrolled
	h.mu.Unlock()
	msg, err := agentproto.Message(agentproto.Stream, h.origin, h.machine, ch, f.Stream)
	if f.Type != "stream" || f.Machine != h.machine || pub == nil || err != nil || !agentproto.Verify(pub, msg, unb64(f.Signature)) {
		h.t.Error("stream signature does not verify")
		c.Close(websocket.StatusPolicyViolation, "")
		return
	}
	h.streams <- &hubStream{c: c, raw: raw, ctx: ctx, frame: f}
	<-h.done // the test owns the connection until cleanup
}

// enrollKey marks k as enrolled for this hub, as a finished enrollment would.
func (h *fakeHub) enrollKey(k *ecdsa.PrivateKey) {
	h.mu.Lock()
	h.enrolled = &k.PublicKey
	h.mu.Unlock()
}

func waitFor[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
		panic("unreachable")
	}
}
