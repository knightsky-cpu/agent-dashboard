package agent

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Pass H5t: the agent's transport, enrollment and state-file checks
// (reviews 147 F5-F11 and 149 F2-F7).

// Review 147 F5, 149 F2: with no client of its own the agent verifies the
// hub's certificate against the system roots: a self-signed hub is refused
// before any request reaches it.
func TestH5DefaultTLSVerification(t *testing.T) {
	h := startHub(t)
	k := newKey(t)
	h.enrollKey(k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a, err := New(Config{Hub: h.origin, Machine: "alpha", Key: k})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Enroll(ctx, "12345678"); err == nil {
		t.Fatal("enrolled with an unverified hub")
	}
	r := runAgent(t, h, func(c *Config) { c.Client = nil })
	select {
	case f := <-h.hellos:
		t.Fatal("hello sent to an unverified hub", f)
	case <-time.After(500 * time.Millisecond):
	}
	h.mu.Lock()
	n := len(h.requests)
	h.mu.Unlock()
	if n != 0 {
		t.Fatal("requests reached an unverified hub:", n)
	}
	stopWithin(t, r, 3*time.Second)
}

// h5tRedirect sends one path elsewhere and counts requests that followed it.
func h5tRedirect(path string, followed *atomic.Int32) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/elsewhere":
				followed.Add(1)
				http.Error(w, "gone", http.StatusNotFound)
			case path:
				http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
			default:
				next.ServeHTTP(w, r)
			}
		})
	}
}

// Review 147 F6, 149 F3: neither the enroll finish nor a WebSocket dial
// follows a redirect.
func TestH5RedirectsRefused(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	t.Run("finish", func(t *testing.T) {
		var followed atomic.Int32
		h := startHubWith(t, hubOpts{wrap: h5tRedirect("/agent/enroll/finish", &followed)})
		a, err := New(h.config(newKey(t)))
		if err != nil {
			t.Fatal(err)
		}
		if err := a.Enroll(ctx, "12345678"); err == nil {
			t.Fatal("a redirected finish succeeded")
		}
		if followed.Load() != 0 {
			t.Fatal("the finish redirect was followed")
		}
	})
	t.Run("connect", func(t *testing.T) {
		var followed atomic.Int32
		h := startHubWith(t, hubOpts{wrap: h5tRedirect("/agent/connect", &followed)})
		r := runAgent(t, h, nil)
		time.Sleep(300 * time.Millisecond) // several dials, with the test backoff
		if followed.Load() != 0 {
			t.Fatal("the connect redirect was followed")
		}
		stopWithin(t, r, 3*time.Second)
	})
	t.Run("stream", func(t *testing.T) {
		var followed atomic.Int32
		h := startHubWith(t, hubOpts{wrap: h5tRedirect("/agent/stream", &followed)})
		r := runAgent(t, h, nil)
		r.tmux.mu.Lock()
		r.tmux.sessions["lab-term-1"] = false
		r.tmux.mu.Unlock()
		hc := waitFor(t, h.controls, "control connection")
		send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "s1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
		if res := receive(t, hc); res.Error != "unavailable" {
			t.Fatalf("redirected stream: %+v", res)
		}
		if followed.Load() != 0 {
			t.Fatal("the stream redirect was followed")
		}
	})
}

// Review 147 F7: a refused enroll finish fails the enrollment, and the hub's
// answer is never echoed.
func TestH5FailedEnrollFinish(t *testing.T) {
	h := startHubWith(t, hubOpts{wrap: func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/agent/enroll/finish" {
				http.Error(w, "hub-private-detail", http.StatusForbidden)
				return
			}
			next.ServeHTTP(w, r)
		})
	}})
	a, err := New(h.config(newKey(t)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err = a.Enroll(ctx, "12345678")
	if err == nil || strings.Contains(err.Error(), "hub-private-detail") {
		t.Fatal("refused finish:", err)
	}
}

// noncanonical is 32 zero bytes in base64url with a padding bit set;
// newlined is the canonical form with a line break, which base64 skips.
var (
	noncanonical = strings.Repeat("A", 42) + "B"
	newlined     = strings.Repeat("A", 20) + `\n` + strings.Repeat("A", 23)
)

// Review 147 F8 and F11: a bad challenge on a stream is never signed; the
// agent closes it with exactly 1008 and answers the attach unavailable.
func TestH5BadStreamChallenge(t *testing.T) {
	for name, frame := range map[string]string{
		"short":        `{"type":"challenge","challenge":"` + b64(make([]byte, 31)) + `"}`,
		"noncanonical": `{"type":"challenge","challenge":"` + noncanonical + `"}`,
		"newline":      `{"type":"challenge","challenge":"` + newlined + `"}`,
		"padded":       `{"type":"challenge","challenge":"` + b64(make([]byte, 32)) + `="}`,
		"extra":        `{"type":"challenge","stream":"` + streamID + `","challenge":"` + b64(make([]byte, 32)) + `"}`,
		"type":         `{"type":"ready","challenge":"` + b64(make([]byte, 32)) + `"}`,
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			codes := make(chan websocket.StatusCode, 1)
			h.streamHook = func(c *websocket.Conn, _ net.Conn, r *http.Request) {
				ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
				defer cancel()
				if c.Write(ctx, websocket.MessageText, []byte(frame)) != nil {
					codes <- -2
					return
				}
				_, _, err := c.Read(ctx)
				codes <- websocket.CloseStatus(err)
			}
			r := runAgent(t, h, nil)
			r.tmux.mu.Lock()
			r.tmux.sessions["lab-term-1"] = false
			r.tmux.mu.Unlock()
			hc := waitFor(t, h.controls, "control connection")
			send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "s1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
			if res := receive(t, hc); res.Error != "unavailable" {
				t.Fatalf("attach over a bad challenge: %+v", res)
			}
			if code := waitFor(t, codes, "close"); code != websocket.StatusPolicyViolation {
				t.Fatal("close code", code)
			}
		})
	}
}

// Review 147 F9: a stream message of exactly maxInput bytes is input; one
// byte more ends the stream.
func TestH5StreamFrameLimitExact(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	big := make([]byte, maxInput)
	for i := range big {
		big[i] = byte(i)
	}
	streamWrite(t, hs, websocket.MessageBinary, big)
	if got := streamRead(t, hs, len(big)); len(got) != len(big) {
		t.Fatal("echo", len(got))
	}
	go hs.c.Write(hs.ctx, websocket.MessageBinary, make([]byte, maxInput+1))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := hs.c.Read(ctx); err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("an oversized message did not end the stream", err)
	}
	closedWithin(t, e, "PTY left open")
}

// Review 147 F10: the state folder must be exactly 0700 and the key file
// exactly 0600 and regular; anything else is refused and never replaced.
func TestH5StateModeMatrix(t *testing.T) {
	for _, mode := range []os.FileMode{0o705, 0o500, 0o750, 0o701} {
		dir := filepath.Join(t.TempDir(), "state")
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, mode); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(dir, 0o700) })
		if err := PrepareStateDir(dir); err == nil {
			t.Fatalf("a %o state folder accepted", mode)
		}
		if _, err := LoadKey(dir); err == nil || errors.Is(err, ErrNoKey) {
			t.Fatalf("LoadKey in a %o folder: %v", mode, err)
		}
	}
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	der, _ := x509.MarshalECPrivateKey(k)
	for _, mode := range []os.FileMode{0o604, 0o400, 0o640, 0o700, 0o601} {
		dir := filepath.Join(t.TempDir(), "state")
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "agent.key")
		write(t, path, der, mode)
		if _, err := LoadKey(dir); err == nil || errors.Is(err, ErrNoKey) {
			t.Fatalf("a %o key file loaded: %v", mode, err)
		}
		if _, err := LoadOrCreateKey(dir); err == nil {
			t.Fatalf("a %o key file used or replaced", mode)
		}
		if info, _ := os.Lstat(path); info.Mode().Perm() != mode {
			t.Fatalf("a %o key file was changed", mode)
		}
	}
	// A FIFO holding a valid key is refused before it is read. The key is
	// padded to the 4 KiB read cap, so a read would return it whole without
	// waiting on the FIFO.
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "agent.key")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Skip("no FIFO here:", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	// Review 165 F3: with no writer at all, LoadKey must not wait on the FIFO.
	loaded := make(chan error, 1)
	go func() { _, err := LoadKey(dir); loaded <- err }()
	select {
	case err := <-loaded:
		if err == nil || errors.Is(err, ErrNoKey) {
			t.Fatal("a writerless FIFO key:", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("LoadKey blocked on a writerless FIFO")
	}
	w, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if _, err := w.Write(append(der, make([]byte, 4096-len(der))...)); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKey(dir); err == nil || errors.Is(err, ErrNoKey) {
		t.Fatal("a FIFO key loaded:", err)
	}
}

// Review 147 F10, 149 F4: a key on any curve but P-256 is refused.
func TestH5NonP256KeyRefused(t *testing.T) {
	for _, curve := range []elliptic.Curve{elliptic.P224(), elliptic.P384(), elliptic.P521()} {
		k, err := ecdsa.GenerateKey(curve, rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := New(Config{Hub: "https://hub.invalid", Machine: "alpha", Key: k}); err == nil {
			t.Fatal("a", curve.Params().Name, "key accepted")
		}
	}
}

// Review 147 F10: a non-canonical challenge is never signed: on the control
// connection the agent closes with 1008; as the enroll answer, nothing is
// finished.
func TestH5NonCanonicalChallenges(t *testing.T) {
	for _, bad := range []string{noncanonical, newlined} {
		h5tNonCanonical(t, bad)
	}
}

func h5tNonCanonical(t *testing.T, bad string) {
	h := startHub(t)
	codes := make(chan websocket.StatusCode, 4)
	h.connectHook = func(c *websocket.Conn, _ net.Conn, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if c.Write(ctx, websocket.MessageText, []byte(`{"type":"challenge","challenge":"`+bad+`"}`)) != nil {
			codes <- -2
			return
		}
		_, _, err := c.Read(ctx)
		codes <- websocket.CloseStatus(err)
	}
	r := runAgent(t, h, nil)
	if code := waitFor(t, codes, "close"); code != websocket.StatusPolicyViolation {
		t.Fatal("close code", code)
	}
	stopWithin(t, r, 3*time.Second)
	h2 := startHub(t)
	h2.mu.Lock()
	h2.enrollBad = `{"challenge":"` + bad + `"}`
	h2.mu.Unlock()
	a, err := New(h2.config(newKey(t)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := a.Enroll(ctx, "12345678"); err == nil {
		t.Fatal("a non-canonical enroll challenge was signed")
	}
	h2.mu.Lock()
	n := len(h2.requests)
	h2.mu.Unlock()
	if n != 1 {
		t.Fatal("finish sent after a non-canonical challenge")
	}
}

// Review 147 F11: refusals on the control connection close with exactly 1008.
func TestH5ControlRefusalsClose1008(t *testing.T) {
	for name, bad := range map[string]struct {
		kind websocket.MessageType
		b    []byte
	}{
		"binary":  {websocket.MessageBinary, []byte("x")},
		"json":    {websocket.MessageText, []byte("{")},
		"unknown": {websocket.MessageText, []byte(`{"type":"list","id":"1","stranger":"x"}`)},
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			runAgent(t, h, nil)
			hc := waitFor(t, h.controls, "control connection")
			sendRaw(t, hc, bad.kind, bad.b)
			ctx, cancel := context.WithTimeout(hc.ctx, 5*time.Second)
			defer cancel()
			if _, _, err := hc.c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
				t.Fatal("close", err)
			}
		})
	}
	h := startHub(t)
	codes := make(chan websocket.StatusCode, 4)
	h.connectHook = func(c *websocket.Conn, _ net.Conn, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if c.Write(ctx, websocket.MessageText, []byte(`{"type":"challenge","challenge":"`+b64(make([]byte, 31))+`"}`)) != nil {
			codes <- -2
			return
		}
		_, _, err := c.Read(ctx)
		codes <- websocket.CloseStatus(err)
	}
	runAgent(t, h, nil)
	if code := waitFor(t, codes, "close"); code != websocket.StatusPolicyViolation {
		t.Fatal("bad challenge close code", code)
	}
}

// Review 149 F6: a control frame over the read limit, whose rest never comes,
// drops the transport at once and the agent dials again.
func TestH5TruncatedOversizedControlFrame(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	waitFor(t, h.hellos, "first hello")
	header := make([]byte, 10)
	header[0], header[1] = 0x81, 0x7f
	binary.BigEndian.PutUint64(header[2:], 1<<20)
	go hc.raw.Write(append(header, make([]byte, agentproto.MaxFrame+1)...))
	dropped(t, hc.raw, closeWindow*3/4)
	waitFor(t, h.hellos, "hello after the oversized frame")
	stopWithin(t, r, 3*time.Second)
}

// Review 149 F7: a trailing JSON value after the enroll answer is refused.
func TestH5TrailingJSONAfterEnrollAnswer(t *testing.T) {
	h := startHub(t)
	a, err := New(h.config(newKey(t)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ok := `{"challenge":"` + b64(make([]byte, 32)) + `"}`
	for _, bad := range []string{ok + ` {}`, ok + ` 1`, ok + ok, ok + ` "x"`, ok + ` null`} {
		h.mu.Lock()
		h.enrollBad = bad
		h.requests = nil
		h.mu.Unlock()
		if err := a.Enroll(ctx, "12345678"); err == nil {
			t.Fatalf("%q accepted", bad)
		}
		h.mu.Lock()
		n := len(h.requests)
		h.mu.Unlock()
		if n != 1 {
			t.Fatalf("finish sent after %q", bad)
		}
	}
}

// --- Review 149 F5: custom dial hooks, a proxy and HTTP/2 ----------------------

// h5tDeadOrigin is an https origin on a loopback port nothing listens on: the
// agent reaches the hub only through the client's own hook or proxy.
func h5tDeadOrigin(t *testing.T) string {
	t.Helper()
	l := listen(t)
	addr := l.Addr().String()
	l.Close()
	return "https://" + addr
}

// h5tProxy is a CONNECT proxy that sends every tunnel to target.
func h5tProxy(t *testing.T, target string) (*url.URL, *atomic.Int32) {
	t.Helper()
	var connects atomic.Int32
	l := listen(t)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var tunnels []net.Conn
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "connect only", http.StatusMethodNotAllowed)
			return
		}
		connects.Add(1)
		up, err := net.Dial("tcp", target)
		if err != nil {
			http.Error(w, "no upstream", http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
		down, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			up.Close()
			return
		}
		mu.Lock()
		tunnels = append(tunnels, up, down)
		mu.Unlock()
		wg.Add(2)
		go func() { defer wg.Done(); io.Copy(up, rw); up.Close(); down.Close() }()
		go func() { defer wg.Done(); io.Copy(down, up); down.Close(); up.Close() }()
	})}
	go server.Serve(l)
	t.Cleanup(func() {
		server.Close()
		mu.Lock()
		for _, c := range tunnels {
			c.Close()
		}
		mu.Unlock()
		wg.Wait() // no tunnel goroutine outlives the test
	})
	u, _ := url.Parse("http://" + l.Addr().String())
	return u, &connects
}

func TestH5DialHooks(t *testing.T) {
	cases := map[string]func(base *http.Transport, real string){
		"DialContext": func(base *http.Transport, real string) {
			base.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, real)
			}
		},
		"Dial": func(base *http.Transport, real string) {
			// DialContext wins over Dial, in the agent as in net/http.
			base.DialContext = nil
			base.Dial = func(network, _ string) (net.Conn, error) { return net.Dial(network, real) }
		},
		"DialTLSContext": func(base *http.Transport, real string) {
			cfg := base.TLSClientConfig.Clone()
			cfg.NextProtos = []string{"http/1.1"}
			base.DialTLSContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
				host, _, _ := net.SplitHostPort(addr)
				c := cfg.Clone()
				c.ServerName = host
				return (&tls.Dialer{Config: c}).DialContext(ctx, network, real)
			}
		},
		"DialTLS": func(base *http.Transport, real string) {
			cfg := base.TLSClientConfig.Clone()
			cfg.NextProtos = []string{"http/1.1"}
			base.DialTLS = func(network, addr string) (net.Conn, error) {
				host, _, _ := net.SplitHostPort(addr)
				c := cfg.Clone()
				c.ServerName = host
				return tls.Dial(network, real, c)
			}
		},
	}
	for name, hook := range cases {
		t.Run(name, func(t *testing.T) {
			h := startHubWith(t, hubOpts{origin: h5tDeadOrigin(t)})
			real := h.server.Listener.Addr().String()
			r := runAgent(t, h, func(c *Config) {
				base := h.server.Client().Transport.(*http.Transport).Clone()
				hook(base, real)
				c.Client = &http.Client{Transport: base}
			})
			h5tHookedLink(t, h, r)
		})
	}
	t.Run("proxy", func(t *testing.T) {
		h := startHubWith(t, hubOpts{origin: h5tDeadOrigin(t)})
		proxy, connects := h5tProxy(t, h.server.Listener.Addr().String())
		r := runAgent(t, h, func(c *Config) {
			base := h.server.Client().Transport.(*http.Transport).Clone()
			base.Proxy = http.ProxyURL(proxy)
			c.Client = &http.Client{Transport: base}
		})
		h5tHookedLink(t, h, r)
		if connects.Load() == 0 {
			t.Fatal("the proxy was not used")
		}
	})
	t.Run("http2", func(t *testing.T) {
		var protos sync.Map
		h := startHubWith(t, hubOpts{h2: true, wrap: func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				protos.Store(r.URL.Path, r.ProtoMajor)
				next.ServeHTTP(w, r)
			})
		}})
		k := newKey(t)
		c := h.config(k)
		base := h.server.Client().Transport.(*http.Transport).Clone()
		base.ForceAttemptHTTP2 = true
		c.Client = &http.Client{Transport: base}
		a, err := New(c)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := a.Enroll(ctx, "12345678"); err != nil {
			t.Fatal(err)
		}
		if p, _ := protos.Load("/agent/enroll"); p != 2 {
			t.Fatal("the enrollment did not use HTTP/2:", p)
		}
		r := runAgent(t, h, func(cc *Config) { cc.Client = c.Client })
		hc := waitFor(t, h.controls, "control connection over an HTTP/2 client")
		send(t, hc, agentproto.Frame{Type: "list", ID: "h2"})
		if got := receive(t, hc); got.ID != "h2" {
			t.Fatal(got)
		}
		if p, _ := protos.Load("/agent/connect"); p != 1 {
			t.Fatal("the WebSocket did not use HTTP/1.1:", p)
		}
		stopWithin(t, r, 3*time.Second)
	})
}

// h5tHookedLink checks a hooked agent end to end: it connects and serves,
// and a stalled close still drops the connection the hook made.
func h5tHookedLink(t *testing.T, h *fakeHub, r *running) {
	t.Helper()
	hc := waitFor(t, h.controls, "control connection through the hook")
	waitFor(t, h.hellos, "hello")
	send(t, hc, agentproto.Frame{Type: "list", ID: "hooked"})
	if got := receive(t, hc); got.ID != "hooked" || got.Error != "" {
		t.Fatal(got)
	}
	sendRaw(t, hc, websocket.MessageText, []byte(`{"type":"nope"}`))
	writeRaw(t, hc.raw, partialHeader)
	dropped(t, hc.raw, 5*time.Second)
	waitFor(t, h.hellos, "hello after the stalled close")
	stopWithin(t, r, 3*time.Second)
}
