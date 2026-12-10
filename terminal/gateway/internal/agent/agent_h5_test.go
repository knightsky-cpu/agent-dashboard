package agent

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// Pass H5t: the hardening follow-ups for the agent.

// Review 147 F12: only enroll creates the state folder; loading the key for
// run reports "not enrolled" and leaves a missing folder missing.
func TestH5LoadKeyLeavesMissingFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "a", "state")
	if _, err := LoadKey(dir); !errors.Is(err, ErrNoKey) {
		t.Fatal("missing folder", err)
	}
	if _, err := os.Lstat(filepath.Dir(dir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("LoadKey created the state folder", err)
	}
	// An existing folder is still checked: a wide one is refused, not "not enrolled".
	wide := filepath.Join(t.TempDir(), "wide")
	if err := os.Mkdir(wide, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wide, 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKey(wide); err == nil || errors.Is(err, ErrNoKey) {
		t.Fatal("wide folder", err)
	}
	// enroll's LoadOrCreateKey still makes the folder and the key.
	if _, err := LoadOrCreateKey(dir); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		t.Fatal("enroll did not make a 0700 folder", err)
	}
}

// Review 147 F13: a caller-supplied key must be a valid P-256 key: D in
// [1, N-1] and X, Y exactly D times the base point.
func TestH5NewRefusesInvalidKeys(t *testing.T) {
	good := newKey(t)
	other := newKey(t)
	n := elliptic.P256().Params().N
	clone := func(k *ecdsa.PrivateKey) *ecdsa.PrivateKey {
		c := *k
		c.D = new(big.Int).Set(k.D)
		c.X, c.Y = new(big.Int).Set(k.X), new(big.Int).Set(k.Y)
		return &c
	}
	cases := map[string]func() *ecdsa.PrivateKey{
		"another key's D": func() *ecdsa.PrivateKey { k := clone(good); k.D = new(big.Int).Set(other.D); return k },
		"X off the key":   func() *ecdsa.PrivateKey { k := clone(good); k.X = new(big.Int).Set(other.X); return k },
		"Y off the key":   func() *ecdsa.PrivateKey { k := clone(good); k.Y = new(big.Int).Add(k.Y, big.NewInt(1)); return k },
		"D zero":          func() *ecdsa.PrivateKey { k := clone(good); k.D = big.NewInt(0); return k },
		"D is N":          func() *ecdsa.PrivateKey { k := clone(good); k.D = new(big.Int).Set(n); return k },
		"D negative":      func() *ecdsa.PrivateKey { k := clone(good); k.D = big.NewInt(-1); return k },
		"D negated":       func() *ecdsa.PrivateKey { k := clone(good); k.D = new(big.Int).Neg(k.D); return k },
		"no D":            func() *ecdsa.PrivateKey { k := clone(good); k.D = nil; return k },
		"no X":            func() *ecdsa.PrivateKey { k := clone(good); k.X = nil; return k },
		"D past 256 bits": func() *ecdsa.PrivateKey { k := clone(good); k.D = new(big.Int).Lsh(big.NewInt(1), 256); return k },
		"D 2^256 + D": func() *ecdsa.PrivateKey {
			k := clone(good)
			k.D = new(big.Int).Add(new(big.Int).Lsh(big.NewInt(1), 256), k.D)
			return k
		},
	}
	for name, make := range cases {
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Fatalf("%s: New panicked instead of refusing: %v", name, p)
				}
			}()
			if _, err := New(Config{Hub: "https://hub.invalid", Machine: "alpha", Key: make()}); err == nil {
				t.Fatalf("%s: invalid key accepted", name)
			}
		}()
	}
	if _, err := New(Config{Hub: "https://hub.invalid", Machine: "alpha", Key: good}); err != nil {
		t.Fatal("a good key refused", err)
	}
}

// --- A raw hub peer: the agent's control connection after "ready", driven
// frame by frame so the test decides when pings and the close are answered.

type h5tPeer struct {
	raw    net.Conn
	mu     sync.Mutex
	pong   bool          // answer pings
	delay  time.Duration // answer the agent's close after this
	pings  atomic.Int32
	closes chan uint16 // close codes the agent sent
}

func h5tReadMasked(r io.Reader) (byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return 0, nil, err
	}
	n := uint64(h[1] & 0x7f)
	switch n {
	case 126:
		var b [2]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return 0, nil, err
		}
		n = uint64(binary.BigEndian.Uint16(b[:]))
	case 127:
		var b [8]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return 0, nil, err
		}
		n = binary.BigEndian.Uint64(b[:])
	}
	var mask [4]byte
	if h[1]&0x80 != 0 {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	p := make([]byte, n)
	if _, err := io.ReadFull(r, p); err != nil {
		return 0, nil, err
	}
	for i := range p {
		p[i] ^= mask[i%4]
	}
	return h[0] & 0x0f, p, nil
}

// h5tWriteFrame writes one unmasked server frame (payload under 126 bytes).
func h5tWriteFrame(w io.Writer, op byte, payload []byte) error {
	_, err := w.Write(append([]byte{0x80 | op, byte(len(payload))}, payload...))
	return err
}

func (p *h5tPeer) loop() {
	for {
		op, payload, err := h5tReadMasked(p.raw)
		if err != nil {
			return
		}
		p.mu.Lock()
		pong, delay := p.pong, p.delay
		p.mu.Unlock()
		switch op {
		case 9:
			p.pings.Add(1)
			if pong {
				_ = h5tWriteFrame(p.raw, 0xA, payload)
			}
		case 8:
			code := uint16(0)
			if len(payload) >= 2 {
				code = binary.BigEndian.Uint16(payload)
			}
			p.closes <- code
			go func() {
				time.Sleep(delay)
				_ = h5tWriteFrame(p.raw, 8, payload[:2])
			}()
		}
	}
}

// h5tPeerHub runs a fake hub whose first control connection becomes a raw
// peer after "ready"; later connections are left waiting.
func h5tPeerHub(t *testing.T) (*fakeHub, chan *h5tPeer) {
	h := startHub(t)
	peers := make(chan *h5tPeer, 1)
	var first atomic.Bool
	h.connectHook = func(c *websocket.Conn, raw net.Conn, r *http.Request) {
		if !first.CompareAndSwap(false, true) {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if _, f, err := challenge(ctx, c); err != nil || f.Type != "hello" {
			t.Error("no hello", err)
			return
		}
		if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ready"})); err != nil {
			t.Error(err)
			return
		}
		p := &h5tPeer{raw: raw, pong: true, closes: make(chan uint16, 4)}
		go p.loop()
		peers <- p
	}
	return h, peers
}

// h5tPingOut waits until a ping has gone out since pongs stopped, so one is
// unanswered and its timeout falls inside whatever close comes next.
func h5tPingOut(t *testing.T, p *h5tPeer) {
	t.Helper()
	n := p.pings.Load()
	deadline := time.Now().Add(5 * time.Second)
	for p.pings.Load() == n {
		if time.Now().After(deadline) {
			t.Fatal("no ping went out")
		}
		time.Sleep(time.Millisecond)
	}
}

func h5tLogged(r *running, what string) bool {
	for {
		select {
		case s := <-r.logs:
			if strings.Contains(s, what) {
				return true
			}
		default:
			return false
		}
	}
}

// Review 152 F1: stopping stops the heartbeat first. A hub slow to answer the
// close keeps the agent's full close window, and no ping timeout is logged
// or cuts the close short.
func TestH5StopKeepsFullCloseWindow(t *testing.T) {
	h, peers := h5tPeerHub(t)
	r := runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = 30*time.Millisecond, 60*time.Millisecond })
	p := waitFor(t, peers, "raw peer")
	time.Sleep(200 * time.Millisecond)
	if p.pings.Load() == 0 {
		t.Fatal("no heartbeat before the stop")
	}
	if h5tLogged(r, "ping") {
		t.Fatal("a ping timed out while the hub answered")
	}
	p.mu.Lock()
	p.pong, p.delay = false, 400*time.Millisecond
	p.mu.Unlock()
	h5tPingOut(t, p)
	start := time.Now()
	r.stop(t)
	d := time.Since(start)
	if code := waitFor(t, p.closes, "the agent's close"); code != uint16(websocket.StatusGoingAway) {
		t.Fatal("close code", code)
	}
	if h5tLogged(r, "did not answer a ping") {
		t.Fatal("a ping timeout was logged during the close")
	}
	if d < 300*time.Millisecond || d > 900*time.Millisecond {
		t.Fatalf("stop took %v: the close window was not kept for the hub's answer at 400ms", d)
	}
}

// Review 152 F1: a clean close from the hub, with a ping still out, logs no
// ping timeout. (That it dials again is TestReconnectAfterHubDrops.)
func TestH5CleanHubCloseLogsNoPingTimeout(t *testing.T) {
	h, peers := h5tPeerHub(t)
	r := runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = 20*time.Millisecond, 5*time.Second })
	p := waitFor(t, peers, "raw peer")
	p.mu.Lock()
	p.pong = false
	p.mu.Unlock()
	time.Sleep(60 * time.Millisecond) // a ping is out, unanswered
	if p.pings.Load() == 0 {
		t.Fatal("no ping out")
	}
	if err := h5tWriteFrame(p.raw, 8, []byte{0x03, 0xe8}); err != nil {
		t.Fatal(err)
	}
	if code := waitFor(t, p.closes, "the agent's close answer"); code != uint16(websocket.StatusNormalClosure) {
		t.Fatal("close answer", code)
	}
	time.Sleep(200 * time.Millisecond)
	if h5tLogged(r, "did not answer a ping") {
		t.Fatal("a clean hub close was logged as a ping timeout")
	}
}

// gateTerminal is a PTY whose writes each wait for the test; it records any
// write that starts after Close.
type gateTerminal struct {
	stuckTerminal
	writes  chan string
	release chan struct{}
	late    atomic.Int32
	mu      sync.Mutex
	sizes   [][2]uint16
	resize  error
	result  func([]byte) (int, error)
	open    func() // closes release once (set by h5tGate)
}

func newGate() *gateTerminal {
	return &gateTerminal{stuckTerminal: *newStuck(), writes: make(chan string, 16), release: make(chan struct{})}
}

func (g *gateTerminal) Write(b []byte) (int, error) {
	select {
	case <-g.closed:
		g.late.Add(1)
	default:
	}
	g.writes <- string(b)
	<-g.release
	if g.result != nil {
		return g.result(b)
	}
	return len(b), nil
}

func (g *gateTerminal) Resize(rows, cols uint16) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sizes = append(g.sizes, [2]uint16{rows, cols})
	return g.resize
}

// Review 152 F6: once the stream has ended the writer takes no queued frame,
// even when one is waiting as the PTY write in progress returns. The writer
// picks between the two at random, so the race is run many times.
func TestH5WriterTakesNothingAfterDone(t *testing.T) {
	h := startHub(t)
	gates := make(chan *gateTerminal, 1)
	r := runAgent(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) {
			g := newGate()
			gates <- g
			return g, nil
		}
	})
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	for i := range 20 {
		send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "w" + string(rune('a'+i)), Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
		hs := waitFor(t, h.streams, "stream")
		if res := receive(t, hc); res.Error != "" {
			t.Fatal(res)
		}
		streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
		g := waitFor(t, gates, "PTY start")
		streamWrite(t, hs, websocket.MessageBinary, []byte("a"))
		waitFor(t, g.writes, "first write")
		streamWrite(t, hs, websocket.MessageBinary, []byte("b"))
		time.Sleep(30 * time.Millisecond) // "b" waits in the queue
		hs.c.CloseNow()
		waitFor(t, g.closed, "PTY close")
		close(g.release)
		time.Sleep(30 * time.Millisecond)
		if n := g.late.Load(); n != 0 {
			t.Fatalf("run %d: the writer wrote %d queued frame(s) after the stream ended", i, n)
		}
		slotsFree(t, r.agent, 5*time.Second)
	}
}
