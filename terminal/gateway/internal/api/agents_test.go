package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"

	"github.com/coder/websocket"
)

// The hub in these tests is "alpha" at https://alpha.invalid; agents are "beta" and "gamma".

func newAgentKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func agentSign(t *testing.T, k *ecdsa.PrivateKey, p agentproto.Purpose, machine string, ch []byte, stream string) []byte {
	t.Helper()
	m, err := agentproto.Message(p, origin, machine, ch, stream)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := agentproto.Sign(k, m)
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

func (f *fixture) agentCode(t *testing.T) string {
	t.Helper()
	code, err := f.api.config.Agents.NewCode()
	if err != nil {
		t.Fatal(err)
	}
	return code
}

// enrollAgent runs the two enrollment routes with no session cookie.
func (f *fixture) enrollAgent(t *testing.T, machine string, k *ecdsa.PrivateKey) {
	t.Helper()
	saved := f.cookie
	f.cookie = nil
	defer func() { f.cookie = saved }()
	out := f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": machine, "publicKey": encode(agentproto.MarshalPublic(&k.PublicKey))}, 200)
	ch := decode(t, out["challenge"])
	if len(ch) != 32 {
		t.Fatal("challenge length")
	}
	f.request(t, "POST", "/agent/enroll/finish", map[string]any{"challenge": encode(ch), "signature": encode(agentSign(t, k, agentproto.Enroll, machine, ch, ""))}, 204)
}

func TestAgentEnrollmentRoutes(t *testing.T) {
	f := setup(t)
	k := newAgentKey(t)
	pub := encode(agentproto.MarshalPublic(&k.PublicKey))
	f.enrollAgent(t, "beta", k)
	// Refusals: wrong code, the hub's own name, a duplicate, malformed values.
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": "00000000", "machine": "gamma", "publicKey": encode(agentproto.MarshalPublic(&newAgentKey(t).PublicKey))}, 403)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": "alpha", "publicKey": encode(agentproto.MarshalPublic(&newAgentKey(t).PublicKey))}, 403)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": "beta", "publicKey": encode(agentproto.MarshalPublic(&newAgentKey(t).PublicKey))}, 403)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": "gamma", "publicKey": pub}, 403)
	code := f.agentCode(t)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": code, "machine": "ga mma", "publicKey": pub}, 400)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": code, "machine": "gamma", "publicKey": "AA"}, 400)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": code, "machine": "gamma", "publicKey": "A+"}, 400)
	f.request(t, "POST", "/agent/enroll", map[string]any{"code": code, "machine": "gamma", "publicKey": pub, "extra": 1}, 400)
	// A bad signature, then the replay of a good one.
	k2 := newAgentKey(t)
	ch := decode(t, f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": "gamma", "publicKey": encode(agentproto.MarshalPublic(&k2.PublicKey))}, 200)["challenge"])
	f.request(t, "POST", "/agent/enroll/finish", map[string]any{"challenge": encode(ch), "signature": encode(agentSign(t, k2, agentproto.Connect, "gamma", ch, ""))}, 403)
	ch = decode(t, f.request(t, "POST", "/agent/enroll", map[string]any{"code": f.agentCode(t), "machine": "gamma", "publicKey": encode(agentproto.MarshalPublic(&k2.PublicKey))}, 200)["challenge"])
	good := map[string]any{"challenge": encode(ch), "signature": encode(agentSign(t, k2, agentproto.Enroll, "gamma", ch, ""))}
	f.request(t, "POST", "/agent/enroll/finish", good, 204)
	f.request(t, "POST", "/agent/enroll/finish", good, 403)
	f.request(t, "POST", "/agent/enroll/finish", map[string]any{"challenge": "A+", "signature": "AA"}, 400)
	// The gate still applies: a POST without the hub's Origin is refused.
	r := httptest.NewRequest("POST", origin+"/agent/enroll", strings.NewReader(`{"code":"1"}`))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.api.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("enroll without Origin", w.Code)
	}
	// The page sees the hub first, then the agents.
	f.enroll(t)
	got := f.request(t, "GET", "/api/machines", nil, 200)["machines"].([]any)
	want := []map[string]any{{"name": "alpha", "online": true, "local": true}, {"name": "beta", "online": false, "local": false}, {"name": "gamma", "online": false, "local": false}}
	if len(got) != len(want) {
		t.Fatal(got)
	}
	for i, m := range got {
		for k, v := range want[i] {
			if m.(map[string]any)[k] != v {
				t.Fatal(i, got)
			}
		}
	}
	// Killed refuses enrollment (and gives out no code: mint it first).
	code = f.agentCode(t)
	f.devices.Kill()
	if f.request(t, "POST", "/agent/enroll", map[string]any{"code": code, "machine": "delta", "publicKey": encode(agentproto.MarshalPublic(&newAgentKey(t).PublicKey))}, 503)["error"] != "killed" {
		t.Fatal("killed")
	}
}

func TestMachinesNeedSession(t *testing.T) {
	f := setup(t)
	f.request(t, "GET", "/api/machines", nil, 401)
	// The agent routes take no session; a stray one is not needed and not used.
	f.request(t, "GET", "/agent/connect", nil, 426)
	f.request(t, "GET", "/agent/stream", nil, 426)
}

func TestAgentMachineRoutesOffline(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.enrollAgent(t, "beta", newAgentKey(t))
	for _, m := range []string{"beta", "gamma"} {
		if f.request(t, "GET", "/api/shells?machine="+m, nil, 503)["error"] != "unavailable" {
			t.Fatal("offline error")
		}
		f.request(t, "POST", "/api/shells", map[string]any{"machine": m}, 503)
		f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": m, "name": "lab-term-1"}), 503)
		f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": m, "shell": "lab-term-1"}), 503)
	}
	// A malformed machine name is a bad request; the hub's own name is the hub.
	f.request(t, "GET", "/api/shells?machine=a%20b", nil, 400)
	f.request(t, "GET", "/api/shells?machine=beta&machine=gamma", nil, 400)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "a/b"}, 400)
	if f.request(t, "POST", "/api/shells", map[string]any{"machine": "alpha"}, 201)["name"] != "lab-term-1" {
		t.Fatal("hub by name")
	}
	if f.request(t, "GET", "/api/shells?machine=alpha", nil, 200)["machine"] != "alpha" || len(f.names) != 1 {
		t.Fatal("hub list")
	}
	// Step-up still applies to an agent machine.
	f.now = f.now.Add(5*time.Minute + time.Millisecond)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 403)
}

func TestHubTicketBoundToMachine(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.names = []string{"lab-term-1"}
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", nil, 403)
	// Naming the hub is the same as leaving the machine out.
	ticket = f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1&machine=alpha", nil, 426)
	f.request(t, "GET", "/ws?ticket=x&shell=lab-term-1&machine=a&machine=b", nil, 400)
	f.request(t, "GET", "/ws?ticket=x&shell=lab-term-1&other=1", nil, 400)
}

// --- A fake agent over real WebSockets ----------------------------------------

func listen(t *testing.T, f *fixture) *httptest.Server {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener; the lead runs the agent WebSocket tests")
	}
	if err != nil {
		t.Fatal(err)
	}
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
	server.Start()
	t.Cleanup(server.Close)
	f.server = server
	return server
}

func dialHub(ctx context.Context, server *httptest.Server, path string, header http.Header) (*websocket.Conn, error) {
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return http.DefaultTransport.RoundTrip(r)
	})
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+path, &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: header})
	return c, err
}

type fakeAgent struct {
	t       *testing.T
	server  *httptest.Server
	machine string
	key     *ecdsa.PrivateKey
	conn    *websocket.Conn
	mu      sync.Mutex
	shells  []agentproto.Shell
	noIDs   bool // FT2: answer as an agent that gives shells no id
	made    int
	attachs []agentproto.Frame // FT2b: the attach frames the hub sent
	resizes chan [2]uint16
	inputs  chan []byte // input bytes the agent's PTY received, as far as the buffer holds
	streams chan *websocket.Conn
	closed  chan struct{}
	// PB: the owners frames the hub sent, the end frames, and an error
	// to answer every attach and end with ("unauthorized" plays an agent
	// that did not verify the owner).
	owners chan agentproto.Frame
	ends   []agentproto.Frame
	refuse string
}

func newFakeAgent(t *testing.T, server *httptest.Server, machine string, k *ecdsa.PrivateKey) *fakeAgent {
	return &fakeAgent{t: t, server: server, machine: machine, key: k, resizes: make(chan [2]uint16, 8), inputs: make(chan []byte, 64), streams: make(chan *websocket.Conn, 8), closed: make(chan struct{}), owners: make(chan agentproto.Frame, 8)}
}

// handshake answers the hub's challenge; sign lets a test send a bad signature.
func (a *fakeAgent) handshake(ctx context.Context, path string, reply func(ch []byte) agentproto.Frame) (*websocket.Conn, error) {
	c, err := dialHub(ctx, a.server, path, nil)
	if err != nil {
		return nil, err
	}
	c.SetReadLimit(1 << 20)
	kind, data, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		c.CloseNow()
		return nil, errors.New("no challenge")
	}
	f, err := agentproto.Decode(data)
	if err != nil || f.Type != "challenge" {
		c.CloseNow()
		return nil, errors.New("bad challenge frame")
	}
	ch, err := bin(f.Challenge)
	if err != nil || len(ch) != 32 {
		c.CloseNow()
		return nil, errors.New("bad challenge")
	}
	if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(reply(ch))); err != nil {
		c.CloseNow()
		return nil, err
	}
	return c, nil
}

func (a *fakeAgent) hello(ch []byte) agentproto.Frame {
	return agentproto.Frame{Type: "hello", Machine: a.machine, Signature: encode(agentSign(a.t, a.key, agentproto.Connect, a.machine, ch, ""))}
}

// connect completes /agent/connect and serves requests until the hub closes it.
func (a *fakeAgent) connect(ctx context.Context, reply func(ch []byte) agentproto.Frame) error {
	if reply == nil {
		reply = a.hello
	}
	c, err := a.handshake(ctx, "/agent/connect", reply)
	if err != nil {
		return err
	}
	kind, data, err := c.Read(ctx)
	if err != nil {
		return err
	}
	if f, err := agentproto.Decode(data); kind != websocket.MessageText || err != nil || f.Type != "ready" {
		c.CloseNow()
		return errors.New("not ready")
	}
	a.conn = c
	go a.serve(ctx, c)
	return nil
}

func (a *fakeAgent) serve(ctx context.Context, c *websocket.Conn) {
	defer close(a.closed)
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			return
		}
		f, err := agentproto.Decode(data)
		if err != nil {
			return
		}
		if f.Type == "owners" {
			// Not a request: the agent answers nothing (PB).
			select {
			case a.owners <- f:
			default:
			}
			continue
		}
		res := agentproto.Frame{Type: "result", ID: f.ID}
		a.mu.Lock()
		if f.Type == "end" {
			a.ends = append(a.ends, f)
		}
		if a.refuse != "" && (f.Type == "end" || f.Type == "attach") {
			res.Error = a.refuse
			f.Type = "refused"
		}
		switch f.Type {
		case "list":
			res.Shells = append([]agentproto.Shell{}, a.shells...)
			if a.noIDs {
				for i := range res.Shells {
					res.Shells[i].ID = ""
				}
			}
			if res.Shells == nil {
				res.Shells = []agentproto.Shell{}
			}
		case "create":
			name := f.Name
			if name == "" {
				name = "lab-term-" + string(rune('1'+len(a.shells)))
			}
			// FT2: each new shell gets an id, never reused.
			a.made++
			id := fmt.Sprintf("id-%s-%s-%04d", a.machine, name, a.made)
			if a.noIDs {
				id = ""
			}
			a.shells = append(a.shells, agentproto.Shell{Name: name, ID: id, Session: fmt.Sprintf("$%d", a.made), Server: fakePid})
			res.Name, res.ShellID = name, id
		case "end":
			res.Error = "not_found"
			for i, s := range a.shells {
				if s.Name == f.Name {
					a.shells = append(a.shells[:i], a.shells[i+1:]...)
					res.Error = ""
					break
				}
			}
		case "attach":
			a.attachs = append(a.attachs, f)
			s, err := a.handshake(ctx, "/agent/stream", func(ch []byte) agentproto.Frame {
				return agentproto.Frame{Type: "stream", Machine: a.machine, Stream: f.Stream, Signature: encode(agentSign(a.t, a.key, agentproto.Stream, a.machine, ch, f.Stream))}
			})
			if err != nil {
				res.Error = "unavailable"
			} else {
				a.streams <- s
				go a.echo(ctx, s)
			}
		}
		a.mu.Unlock()
		if c.Write(ctx, websocket.MessageText, agentproto.Encode(res)) != nil {
			return
		}
	}
}

// echo plays the PTY: resizes are recorded, input comes back as output.
func (a *fakeAgent) echo(ctx context.Context, s *websocket.Conn) {
	for {
		kind, data, err := s.Read(ctx)
		if err != nil {
			return
		}
		if kind == websocket.MessageText {
			f, err := agentproto.Decode(data)
			if err != nil || f.Type != "resize" {
				return
			}
			a.resizes <- [2]uint16{f.Rows, f.Cols}
			continue
		}
		select {
		case a.inputs <- data:
		default:
		}
		if s.Write(ctx, websocket.MessageBinary, data) != nil {
			return
		}
	}
}

func waitClosed(t *testing.T, ctx context.Context, c *websocket.Conn, what string) error {
	t.Helper()
	for {
		_, _, err := c.Read(ctx)
		if err != nil {
			if ctx.Err() != nil {
				t.Fatal(what, "still open")
			}
			return err
		}
	}
}

func TestAgentConnectRefusals(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	// Another key, an unknown machine, the wrong purpose, a stream id on a hello: closed, never ready.
	for name, reply := range map[string]func([]byte) agentproto.Frame{
		"other key": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, newAgentKey(t), agentproto.Connect, "beta", ch, ""))}
		},
		"unknown machine": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "gamma", Signature: encode(agentSign(t, k, agentproto.Connect, "gamma", ch, ""))}
		},
		"wrong purpose": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, k, agentproto.Enroll, "beta", ch, ""))}
		},
		"wrong type": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "stream", Machine: "beta", Signature: encode(agentSign(t, k, agentproto.Connect, "beta", ch, ""))}
		},
		"other spelling": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "BETA", Signature: encode(agentSign(t, k, agentproto.Connect, "BETA", ch, ""))}
		},
		"other challenge": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, k, agentproto.Connect, "beta", make([]byte, 32), ""))}
		},
		"stream id on a hello": func(ch []byte) agentproto.Frame {
			return agentproto.Frame{Type: "hello", Machine: "beta", Stream: "c3RyZWFtLWlkLTAwMDAwMQ", Signature: encode(agentSign(t, k, agentproto.Connect, "beta", ch, ""))}
		},
	} {
		if err := a.connect(ctx, reply); err == nil {
			t.Fatal("connected with", name)
		}
	}
	if f.api.config.Agents.Machines()[0].Online {
		t.Fatal("refused agent online")
	}
	// A stream nobody offered is refused.
	s, err := a.handshake(ctx, "/agent/stream", func(ch []byte) agentproto.Frame {
		return agentproto.Frame{Type: "stream", Machine: "beta", Stream: "c3RyZWFtLWlkLTAwMDAwMQ", Signature: encode(agentSign(t, k, agentproto.Stream, "beta", ch, "c3RyZWFtLWlkLTAwMDAwMQ"))}
	})
	if err != nil {
		t.Fatal(err)
	}
	waitClosed(t, ctx, s, "unoffered stream")
	// A WebSocket Origin other than the hub's is refused before the upgrade.
	if _, err := dialHub(ctx, server, "/agent/connect", http.Header{"Origin": {"https://evil.invalid"}}); err == nil {
		t.Fatal("foreign origin accepted")
	}
	// A good hello connects; a second connection replaces the first.
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	first := a
	if !f.api.config.Agents.Machines()[0].Online {
		t.Fatal("not online")
	}
	b := newFakeAgent(t, server, "beta", k)
	if err := b.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	select {
	case <-first.closed:
	case <-ctx.Done():
		t.Fatal("older connection kept")
	}
	if !f.api.config.Agents.Machines()[0].Online {
		t.Fatal("replacement offline")
	}
}

func TestAgentShellsEndToEnd(t *testing.T) {
	for _, end := range []string{"revoke", "kill", "remove"} {
		t.Run(end, func(t *testing.T) {
			f := setup(t)
			server := listen(t, f)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			device := f.enroll(t)
			f.step(t, 1)
			k := newAgentKey(t)
			f.enrollAgent(t, "beta", k)
			a := newFakeAgent(t, server, "beta", k)
			if err := a.connect(ctx, nil); err != nil {
				t.Fatal(err)
			}
			machines := f.request(t, "GET", "/api/machines", nil, 200)["machines"].([]any)
			if machines[1].(map[string]any)["online"] != true {
				t.Fatal("agent not online", machines)
			}
			list := f.request(t, "GET", "/api/shells?machine=beta", nil, 200)
			if list["machine"] != "beta" || list["max"] != float64(8) || len(list["shells"].([]any)) != 0 {
				t.Fatal("agent list", list)
			}
			if f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)["name"] != "lab-term-1" {
				t.Fatal("agent create")
			}
			f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta", "name": "lab-term-x"}, 201)
			f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-x"}), 204)
			f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-x"}), 404)
			if shells := f.request(t, "GET", "/api/shells?machine=beta", nil, 200)["shells"].([]any); len(shells) != 1 || len(f.names) != 0 {
				t.Fatal("forwarded to the wrong machine", shells, f.names)
			}
			f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-9"}), 404)
			// A ticket for beta's shell is bound to beta.
			ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
			f.request(t, "GET", "/ws?ticket="+ticket+"&shell=lab-term-1", nil, 403)
			// A foreign Origin is refused before the agent is asked to attach.
			ticket = f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
			if _, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", http.Header{"Origin": {"https://evil.invalid"}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}); err == nil {
				t.Fatal("foreign origin accepted")
			}
			select {
			case <-a.streams:
				t.Fatal("agent attached for a refused socket")
			case <-time.After(100 * time.Millisecond):
			}
			ticket = f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
			header := http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}
			browser, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", header)
			if err != nil {
				t.Fatal(err)
			}
			defer browser.CloseNow()
			var stream *websocket.Conn
			select {
			case stream = <-a.streams:
			case <-ctx.Done():
				t.Fatal("no agent stream")
			}
			if err := browser.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":37,"cols":121}`)); err != nil {
				t.Fatal(err)
			}
			select {
			case got := <-a.resizes:
				if got != [2]uint16{37, 121} {
					t.Fatal("resize", got)
				}
			case <-ctx.Done():
				t.Fatal("resize not forwarded")
			}
			data := []byte{0, 13, 10, 0xf0, 0x9f, 0x98, 0x80, 255}
			if err := browser.Write(ctx, websocket.MessageBinary, data); err != nil {
				t.Fatal(err)
			}
			var got []byte
			for len(got) < len(data) {
				kind, part, err := browser.Read(ctx)
				if err != nil || kind != websocket.MessageBinary {
					t.Fatal("echo", err)
				}
				got = append(got, part...)
			}
			if !bytes.Equal(got, data) {
				t.Fatal("echo changed bytes")
			}
			code := websocket.StatusPolicyViolation
			switch end {
			case "revoke":
				f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": device}, 204)
			case "kill":
				f.devices.Kill()
			case "remove":
				if err := f.api.config.Agents.Remove("beta"); err != nil {
					t.Fatal(err)
				}
				code = websocket.StatusNormalClosure
			}
			_, _, err = browser.Read(ctx)
			if end != "remove" && websocket.CloseStatus(err) != code {
				t.Fatal("browser socket not closed", err)
			}
			if err == nil {
				t.Fatal("browser socket open")
			}
			waitClosed(t, ctx, stream, "agent stream")
			if end != "revoke" {
				select {
				case <-a.closed:
				case <-ctx.Done():
					t.Fatal("agent connection kept")
				}
			}
			if end == "kill" {
				if _, err := dialHub(ctx, server, "/agent/connect", nil); err == nil {
					t.Fatal("connect while killed")
				}
			}
		})
	}
}

func TestAgentsRegistryMustMatchHub(t *testing.T) {
	f := setup(t)
	for _, c := range []agents.Config{{Origin: "https://other.invalid", Hub: "alpha"}, {Origin: origin, Hub: "beta"}} {
		reg, err := agents.New(c)
		if err != nil {
			t.Fatal(err)
		}
		config := f.api.config
		config.Agents = reg
		if _, err := New(config); err == nil {
			t.Fatal("mismatched agents registry accepted", c)
		}
	}
	reg, _ := agents.New(agents.Config{Origin: origin, Hub: "alpha"})
	config := f.api.config
	config.Agents = reg
	if _, err := New(config); err != nil {
		t.Fatal(err)
	}
}

// A stream the agent has claimed but no browser socket holds yet still ends
// on the kill switch.
func TestKillClosesUnbridgedStream(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	s, err := f.api.config.Agents.OpenStream(ctx, "beta", ft2cShell("lab-term-1", "$1"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	stream := <-a.streams
	f.devices.Kill()
	waitClosed(t, ctx, stream, "unbridged agent stream")
}

// Shutting the gateway down (SIGTERM) also closes the agents' connections.
func TestCloseEndsAgentConnections(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.api.Close(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-a.closed:
	case <-time.After(time.Second):
		t.Fatal("agent connection kept after Close")
	}
}

// Input on an agent's shell keeps the owner's session fresh, as on the hub's own.
func TestAgentInputRefreshesIdle(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	f.enroll(t)
	f.step(t, 1)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	ticket := f.request(t, "POST", "/api/ticket", f.tabbed(t, "attach", map[string]any{"machine": "beta", "shell": "lab-term-1"}), 200)["ticket"].(string)
	c, err := dialHub(ctx, server, "/ws?ticket="+ticket+"&shell=lab-term-1&machine=beta", http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		f.advance(40 * time.Minute)
		data := []byte("typing\n")
		if err := c.Write(ctx, websocket.MessageBinary, data); err != nil {
			t.Fatal(err)
		}
		var got []byte
		for len(got) < len(data) {
			_, part, e := c.Read(ctx)
			if e != nil {
				t.Fatal("echo", i, e)
			}
			got = append(got, part...)
		}
	}
	if !f.table.Allowed(f.cookie.Value) {
		t.Fatal("session expired while the owner was typing on an agent")
	}
}

// --- Review 145 -----------------------------------------------------------------

// dialStatus dials an agent route and returns the refusal's status, or 101.
func dialStatus(ctx context.Context, server *httptest.Server, path string) (*websocket.Conn, int) {
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return http.DefaultTransport.RoundTrip(r)
	})
	c, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+path, &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		if resp == nil {
			return nil, 0
		}
		return nil, resp.StatusCode
	}
	return c, 101
}

// readChallenge reads the hub's challenge on a fresh agent socket.
func readChallenge(t *testing.T, ctx context.Context, c *websocket.Conn) []byte {
	t.Helper()
	kind, data, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		t.Fatal("no challenge", err)
	}
	f, err := agentproto.Decode(data)
	if err != nil || f.Type != "challenge" {
		t.Fatal("bad challenge frame")
	}
	ch, err := bin(f.Challenge)
	if err != nil {
		t.Fatal(err)
	}
	return ch
}

// F1: only a few agent handshakes may be in progress at once; more are
// refused before the upgrade, and a finished one frees its place.
func TestAgentHandshakesCapped(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// A connected agent and a claimed stream hold no place.
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	s, err := f.api.config.Agents.OpenStream(ctx, "beta", ft2cShell("lab-term-1", "$1"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var stalled []*websocket.Conn
	defer func() {
		for _, c := range stalled {
			c.CloseNow()
		}
	}()
	for i := 0; i < 16; i++ {
		c, status := dialStatus(ctx, server, "/agent/connect")
		if status != 101 {
			t.Fatal("handshake", i, "refused", status)
		}
		readChallenge(t, ctx, c)
		stalled = append(stalled, c)
	}
	if _, status := dialStatus(ctx, server, "/agent/stream"); status != 503 {
		t.Fatal("handshake over the cap", status)
	}
	stalled[0].CloseNow()
	for {
		c, status := dialStatus(ctx, server, "/agent/connect")
		if status == 101 {
			c.CloseNow()
			break
		}
		if ctx.Err() != nil {
			t.Fatal("a finished handshake kept its place")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// rawAgent is an agent socket with no WebSocket library behind it, so it
// never answers a close frame.
func rawAgent(t *testing.T, server *httptest.Server, path string) (net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: alpha.invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n", path)
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil || resp.StatusCode != 101 {
		t.Fatal("upgrade", err)
	}
	return conn, br
}

func readRawFrame(br *bufio.Reader) (byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(br, h[:]); err != nil {
		return 0, nil, err
	}
	n := uint64(h[1] & 0x7f)
	switch n {
	case 126:
		var b [2]byte
		if _, err := io.ReadFull(br, b[:]); err != nil {
			return 0, nil, err
		}
		n = uint64(binary.BigEndian.Uint16(b[:]))
	case 127:
		var b [8]byte
		if _, err := io.ReadFull(br, b[:]); err != nil {
			return 0, nil, err
		}
		n = binary.BigEndian.Uint64(b[:])
	}
	p := make([]byte, n)
	_, err := io.ReadFull(br, p)
	return h[0] & 0x0f, p, err
}

// F1: a refused handshake drops the connection at once, even when the agent
// never answers the hub's close frame.
func TestRefusedHandshakeDropsPromptly(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	for _, path := range []string{"/agent/connect", "/agent/stream"} {
		conn, br := rawAgent(t, server, path)
		if op, _, err := readRawFrame(br); err != nil || op != 1 {
			t.Fatal("no challenge", err)
		}
		// One masked text frame, {}, with an all-zero mask.
		if _, err := conn.Write([]byte{0x81, 0x82, 0, 0, 0, 0, '{', '}'}); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		for {
			if _, _, err := readRawFrame(br); err != nil {
				break
			}
		}
		if d := time.Since(start); d > 2*time.Second {
			t.Fatal(path, "connection held for", d)
		}
	}
}

// F2: after Close no agent connects, and a handshake in progress is ended.
func TestNoAgentAfterClose(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	c, status := dialStatus(ctx, server, "/agent/connect")
	if status != 101 {
		t.Fatal(status)
	}
	defer c.CloseNow()
	ch := readChallenge(t, ctx, c)
	if err := f.api.Close(ctx); err != nil {
		t.Fatal(err)
	}
	hello := agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, k, agentproto.Connect, "beta", ch, ""))}
	_ = c.Write(ctx, websocket.MessageText, agentproto.Encode(hello))
	if _, data, err := c.Read(ctx); err == nil {
		t.Fatal("an in-flight handshake went on after Close:", string(data))
	}
	if f.api.config.Agents.Machines()[0].Online {
		t.Fatal("online after Close")
	}
	if _, status := dialStatus(ctx, server, "/agent/connect"); status != 503 {
		t.Fatal("a new agent connection after Close", status)
	}
}

// F3: the kill switch, thrown while a handshake is in progress, refuses it.
func TestKillRefusesInFlightHandshake(t *testing.T) {
	f := setup(t)
	server := listen(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	c, status := dialStatus(ctx, server, "/agent/connect")
	if status != 101 {
		t.Fatal(status)
	}
	defer c.CloseNow()
	ch := readChallenge(t, ctx, c)
	f.devices.Kill()
	hello := agentproto.Frame{Type: "hello", Machine: "beta", Signature: encode(agentSign(t, k, agentproto.Connect, "beta", ch, ""))}
	_ = c.Write(ctx, websocket.MessageText, agentproto.Encode(hello))
	if _, data, err := c.Read(ctx); err == nil {
		t.Fatal("ready while killed:", string(data))
	}
	if f.api.config.Agents.Machines()[0].Online {
		t.Fatal("online while killed")
	}
}

type quietStream struct{ closed chan struct{} }

func (q *quietStream) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	select {
	case <-q.closed:
		return 0, nil, io.EOF
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	}
}
func (q *quietStream) Write(context.Context, websocket.MessageType, []byte) error { return nil }
func (q *quietStream) CloseNow() error                                            { return nil }

// F3: while killed, no stream is claimed and no agent code is given out.
func TestKillRefusesClaimAndCode(t *testing.T) {
	f := setup(t)
	reg := f.api.config.Agents
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	sent := make(chan agentproto.Frame, 4)
	ch, _ := agents.Challenge()
	if _, err := reg.Connect("beta", ch, agentSign(t, k, agentproto.Connect, "beta", ch, ""), func(_ context.Context, b []byte) error {
		fr, _ := agentproto.Decode(b)
		sent <- fr
		return nil
	}, func() {}); err != nil {
		t.Fatal(err)
	}
	go reg.OpenStream(context.Background(), "beta", ft2cShell("lab-term-1", "$1"))
	attach := <-sent
	f.devices.Kill()
	if _, err := reg.ClaimStream("beta", attach.Stream, &quietStream{closed: make(chan struct{})}); err == nil {
		t.Fatal("a stream was claimed while killed")
	}
	if _, err := reg.NewCode(); err == nil {
		t.Fatal("an agent code while killed")
	}
}

// F3: the kill check runs at once, not first after one poll interval.
func TestUntilKilledChecksAtOnce(t *testing.T) {
	f := setup(t)
	f.devices.Kill()
	start := time.Now()
	stopped := false
	f.api.untilKilled(make(chan struct{}), func() { stopped = true })
	if !stopped || time.Since(start) >= killPoll/2 {
		t.Fatal("kill noticed late", time.Since(start))
	}
}
