package agent

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/shells"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// fakeTmux stands in for tmux through shells.Config.Run: no real tmux runs.
type fakeTmux struct {
	mu       sync.Mutex
	sessions map[string]bool
	ids      map[string]string // FT2: @lab-term-id options set; else "id-of-<name>"
	sids     map[string]string // FT2b: tmux's session ids set; else sidOf(name)
	pid      string            // FT2c: the server's pid; "4242" when empty
	fail     bool
	calls    [][]string
	// gate, when set before a request, holds every tmux call until it closes.
	gate chan struct{}
}

func (f *fakeTmux) run(_ context.Context, argv []string, dir string) ([]byte, error) {
	f.mu.Lock()
	gate := f.gate
	f.mu.Unlock()
	if gate != nil {
		<-gate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, append([]string(nil), argv...))
	if f.fail {
		return nil, errors.New("tmux command failed")
	}
	// FT2c's tmux: the name last after the server's pid; ids read and set,
	// sessions ended and verified by the session's own id.
	pid := f.pid
	if pid == "" {
		pid = "4242"
	}
	sid := func(name string) string {
		if s := f.sids[name]; s != "" {
			return s
		}
		return sidOf(name)
	}
	id := func(name string) string {
		if v := f.ids[name]; v != "" {
			return v
		}
		return "id-of-" + name
	}
	nameOf := func(session string) string {
		for name := range f.sessions {
			if sid(name) == session {
				return name
			}
		}
		return ""
	}
	switch argv[1] {
	case "list-sessions":
		var lines []string
		for name, attached := range f.sessions {
			n := "0"
			if attached {
				n = "1"
			}
			lines = append(lines, format(argv, name, n, pid, sid(name)))
		}
		sort.Strings(lines)
		return []byte(strings.Join(append(lines, format(argv, "unrelated", "1", pid, "$99")), "\n")), nil
	case "show-options":
		if name := nameOf(argv[3]); name != "" {
			return []byte(id(name) + "\n"), nil
		}
	case "new-session":
		f.sessions[argv[4]] = false
		delete(f.ids, argv[4])
		return []byte(sid(argv[4]) + " " + pid + "\n"), nil
	case "kill-session":
		delete(f.sessions, nameOf(argv[3]))
	case "set-option":
		if name := nameOf(argv[3]); name != "" && argv[4] == "@lab-term-id" {
			if f.ids == nil {
				f.ids = map[string]string{}
			}
			f.ids[name] = argv[5]
		}
	case "display-message":
		if name := nameOf(argv[4]); name != "" {
			return []byte(pid + " " + argv[4] + " " + id(name) + "\n"), nil
		}
		return []byte(pid + " \n"), nil
	}
	return nil, nil
}

// format answers list-sessions in exactly the -F format the shells package asked for.
func format(argv []string, name, attached, pid, sid string) string {
	return strings.NewReplacer("#{session_name}", name, "#{session_attached}", attached, "#{pid}", pid, "#{session_id}", sid).Replace(argv[len(argv)-1])
}

// sidOf is a shell's tmux session id unless a test set another: "$N" for
// lab-term-N (FT2b).
func sidOf(name string) string {
	if n, ok := strings.CutPrefix(name, "lab-term-"); ok {
		if _, err := strconv.Atoi(n); err == nil {
			return "$" + n
		}
	}
	return "$" + strconv.Itoa(100+len(name))
}

func newShells(t *testing.T, f *fakeTmux) *shells.Manager {
	t.Helper()
	if f.sessions == nil {
		f.sessions = map[string]bool{}
	}
	m, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: f.run})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// echoTerminal is an in-memory PTY: what is written comes back out.
type echoTerminal struct {
	r      *io.PipeReader
	w      *io.PipeWriter
	mu     sync.Mutex
	sizes  [][2]uint16
	closed chan struct{}
	once   sync.Once
}

func newEcho() *echoTerminal {
	r, w := io.Pipe()
	return &echoTerminal{r: r, w: w, closed: make(chan struct{})}
}
func (e *echoTerminal) Read(b []byte) (int, error)  { return e.r.Read(b) }
func (e *echoTerminal) Write(b []byte) (int, error) { return e.w.Write(b) }
func (e *echoTerminal) Resize(rows, cols uint16) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.sizes = append(e.sizes, [2]uint16{rows, cols})
	return nil
}
func (e *echoTerminal) Close() error {
	e.once.Do(func() { e.w.Close(); e.r.Close(); close(e.closed) })
	return nil
}

type starts struct {
	mu    sync.Mutex
	argv  [][]string
	opts  []term.Options
	terms chan *echoTerminal
}

func (s *starts) start(_ context.Context, argv []string, o term.Options) (Terminal, error) {
	s.mu.Lock()
	s.argv = append(s.argv, append([]string(nil), argv...))
	s.opts = append(s.opts, o)
	s.mu.Unlock()
	e := newEcho()
	s.terms <- e
	return e, nil
}

type running struct {
	agent  *Agent
	cancel context.CancelFunc
	done   chan error
	tmux   *fakeTmux
	starts *starts
	logs   chan string
}

// runAgent enrolls a fresh key on h and runs an agent against it.
func runAgent(t *testing.T, h *fakeHub, tweak func(*Config)) *running {
	t.Helper()
	k := newKey(t)
	h.enrollKey(k)
	r := &running{tmux: &fakeTmux{}, starts: &starts{terms: make(chan *echoTerminal, 8)}, done: make(chan error, 1), logs: make(chan string, 64)}
	c := h.config(k)
	c.Shells = newShells(t, r.tmux)
	c.Start = r.starts.start
	c.MinBackoff, c.MaxBackoff = 10*time.Millisecond, 40*time.Millisecond
	c.StateDir = stateFolder(t)
	c.Log = func(s string) {
		select {
		case r.logs <- s:
		default:
		}
	}
	if tweak != nil {
		tweak(&c)
	}
	a, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	r.agent = a
	ctx, cancel := context.WithCancel(context.Background())
	r.cancel = cancel
	go func() { r.done <- a.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-r.done:
		case <-time.After(10 * time.Second):
			t.Error("agent did not stop")
		}
	})
	return r
}

func (r *running) stop(t *testing.T) {
	t.Helper()
	r.cancel()
	select {
	case err := <-r.done:
		if err != nil {
			t.Fatal("Run returned", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("agent did not stop on cancel")
	}
	r.done <- nil // keep the cleanup's receive satisfied
}

func send(t *testing.T, hc *hubConn, f agentproto.Frame) {
	t.Helper()
	if err := hc.c.Write(hc.ctx, websocket.MessageText, agentproto.Encode(f)); err != nil {
		t.Fatal("hub write", err)
	}
}

func sendRaw(t *testing.T, hc *hubConn, kind websocket.MessageType, b []byte) {
	t.Helper()
	if err := hc.c.Write(hc.ctx, kind, b); err != nil {
		t.Fatal("hub write", err)
	}
}

func receive(t *testing.T, hc *hubConn) agentproto.Frame {
	t.Helper()
	ctx, cancel := context.WithTimeout(hc.ctx, 10*time.Second)
	defer cancel()
	kind, b, err := hc.c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		t.Fatal("hub read", kind, err)
	}
	f, err := agentproto.Decode(b)
	if err != nil {
		t.Fatalf("agent sent a frame the protocol refuses: %s", b)
	}
	return f
}

// The hello carries exactly the type, machine and a signature that verifies
// (the fake hub checks it with agentproto.Verify before sending ready).
func TestConnectHandshake(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hello := waitFor(t, h.hellos, "hello")
	if hello.Type != "hello" || hello.Machine != "alpha" || hello.Signature == "" ||
		!reflect.DeepEqual(hello, agentproto.Frame{Type: "hello", Machine: "alpha", Signature: hello.Signature}) {
		t.Fatalf("hello frame %+v", hello)
	}
	hc := waitFor(t, h.controls, "verified control connection")
	send(t, hc, agentproto.Frame{Type: "list", ID: "1"})
	if f := receive(t, hc); f.Type != "result" || f.ID != "1" || f.Error != "" {
		t.Fatalf("list after ready: %+v", f)
	}
	h.mu.Lock()
	req := h.requests[len(h.requests)-1]
	h.mu.Unlock()
	if req.URL.Path != "/agent/connect" {
		t.Fatal("dialled", req.URL.Path)
	}
	r.stop(t)
	// The agent closes its connection when it stops.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := hc.c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusGoingAway {
		t.Fatal("stop did not close the control connection with going-away", err)
	}
}

func TestRequests(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = true
	r.tmux.mu.Unlock()

	ask := func(f agentproto.Frame) agentproto.Frame {
		t.Helper()
		send(t, hc, f)
		got := receive(t, hc)
		if got.Type != "result" || got.ID != f.ID {
			t.Fatalf("answer to %+v: %+v", f, got)
		}
		return got
	}
	if got := ask(agentproto.Frame{Type: "list", ID: "a1"}); !reflect.DeepEqual(got.Shells, []agentproto.Shell{{Name: "lab-term-1", ID: "id-of-lab-term-1", Attached: true, Session: "$1", Server: "4242"}}) || got.Error != "" {
		t.Fatalf("list %+v", got)
	}
	if got := ask(agentproto.Frame{Type: "create", ID: "a2"}); got.Name != "lab-term-2" || got.Error != "" {
		t.Fatalf("create %+v", got)
	}
	if got := ask(agentproto.Frame{Type: "create", ID: "a3", Name: "lab-term-x"}); got.Name != "lab-term-x" || got.Error != "" {
		t.Fatalf("named create %+v", got)
	}
	if got := ask(signed(t, h.origin, agentproto.Frame{Type: "end", ID: "a4", Name: "lab-term-x"})); got.Error != "" || got.Name != "" {
		t.Fatalf("end %+v", got)
	}
	r.tmux.mu.Lock()
	_, still := r.tmux.sessions["lab-term-x"]
	r.tmux.mu.Unlock()
	if still {
		t.Fatal("end did not kill the session")
	}
	for _, c := range []struct {
		f    agentproto.Frame
		want string
	}{
		{signed(t, h.origin, agentproto.Frame{Type: "end", ID: "e1", Name: "lab-term-9"}), "not_found"},
		{agentproto.Frame{Type: "end", ID: "e2", Name: "other"}, "bad_request"},
		{agentproto.Frame{Type: "end", ID: "e3"}, "bad_request"},
		{agentproto.Frame{Type: "create", ID: "e4", Name: "../x"}, "bad_request"},
		{agentproto.Frame{Type: "create", ID: "e5", Name: "lab-term-1"}, "limit"},
		{agentproto.Frame{Type: "list", ID: "e6", Name: "lab-term-1"}, "bad_request"},
		{signed(t, h.origin, agentproto.Frame{Type: "end", ID: "e7", Name: "lab-term-1", Stream: "c3RyZWFtLWlkLTAwMDAwMQ"}), "bad_request"},
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "e8", Name: "lab-term-9", Session: "$9", ShellID: "id-of-lab-term-9", Server: "4242", Stream: "c3RyZWFtLWlkLTAwMDAwMQ"}), "not_found"},
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "e9", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: "short"}), "bad_request"},
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "e10", Name: "lab-term-1"}), "bad_request"},
		{agentproto.Frame{Type: "attach", ID: "e11", Name: "lab", Stream: "c3RyZWFtLWlkLTAwMDAwMQ"}, "bad_request"},
		{agentproto.Frame{Type: "create", ID: "e12", Name: "lab-term-7", Stream: "c3RyZWFtLWlkLTAwMDAwMQ"}, "bad_request"},
		{signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "e13", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: "c3RyZWFtLWlkLTAwMDAwMQ", Machine: "alpha"}), "bad_request"},
	} {
		if got := ask(c.f); got.Error != c.want || got.Name != "" || got.Shells != nil {
			t.Fatalf("%+v: got %+v, want %s", c.f, got, c.want)
		}
	}
	// The shell cap answers limit.
	r.tmux.mu.Lock()
	for i := 3; len(r.tmux.sessions) < shells.Max; i++ {
		r.tmux.sessions["lab-term-c"+strings.Repeat("x", i)] = false
	}
	r.tmux.mu.Unlock()
	if got := ask(agentproto.Frame{Type: "create", ID: "l1"}); got.Error != "limit" {
		t.Fatalf("over the cap: %+v", got)
	}
	// tmux failing is unavailable, never a crash.
	r.tmux.mu.Lock()
	r.tmux.fail = true
	r.tmux.mu.Unlock()
	for _, f := range []agentproto.Frame{{Type: "list", ID: "u1"}, {Type: "create", ID: "u2"}, signed(t, h.origin, agentproto.Frame{Type: "end", ID: "u3", Name: "lab-term-1"})} {
		if got := ask(f); got.Error != "unavailable" {
			t.Fatalf("tmux down, %+v: %+v", f, got)
		}
	}
}

// Frames the agent does not serve are ignored; the connection stays usable.
func TestIgnoredFrames(t *testing.T) {
	h := startHub(t)
	runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	for _, f := range []agentproto.Frame{
		{Type: "list"}, // no id: nothing to answer
		{Type: "list", ID: strings.Repeat("i", 129)},
		{Type: "ready"},
		{Type: "challenge", Challenge: b64(make([]byte, 32))},
		{Type: "resize", Rows: 1, Cols: 1},
		{Type: "result", ID: "x"},
		{Type: "hello", Machine: "alpha"},
	} {
		send(t, hc, f)
	}
	send(t, hc, agentproto.Frame{Type: "list", ID: "after"})
	if got := receive(t, hc); got.ID != "after" {
		t.Fatalf("first answer %+v: an ignored frame was answered", got)
	}
}

// Anything the protocol refuses closes the connection; the agent never
// crashes and dials again.
func TestBadFramesCloseAndReconnect(t *testing.T) {
	for name, bad := range map[string]struct {
		kind websocket.MessageType
		b    []byte
	}{
		"binary":  {websocket.MessageBinary, []byte("x")},
		"json":    {websocket.MessageText, []byte("{")},
		"unknown": {websocket.MessageText, []byte(`{"type":"list","id":"1","stranger":"x"}`)},
		"type":    {websocket.MessageText, []byte(`{"type":"shell","id":"1"}`)},
		"two":     {websocket.MessageText, []byte(`{"type":"list","id":"1"}{"type":"list","id":"2"}`)},
		"large":   {websocket.MessageText, []byte(`{"type":"list","id":"` + strings.Repeat("a", agentproto.MaxFrame) + `"}`)},
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			runAgent(t, h, nil)
			hc := waitFor(t, h.controls, "control connection")
			sendRaw(t, hc, bad.kind, bad.b)
			ctx, cancel := context.WithTimeout(hc.ctx, 5*time.Second)
			defer cancel()
			_, _, err := hc.c.Read(ctx)
			if err == nil || errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("bad frame did not close the connection", err)
			}
			waitFor(t, h.hellos, "first hello")
			waitFor(t, h.hellos, "hello after reconnect")
		})
	}
}

// A malformed challenge is never signed: the agent hangs up and retries.
func TestBadChallengeRefused(t *testing.T) {
	for name, frame := range map[string]string{
		"short":  `{"type":"challenge","challenge":"` + b64(make([]byte, 31)) + `"}`,
		"padded": `{"type":"challenge","challenge":"` + b64(make([]byte, 32)) + `="}`,
		"type":   `{"type":"ready","challenge":"` + b64(make([]byte, 32)) + `"}`,
		"extra":  `{"type":"challenge","id":"1","challenge":"` + b64(make([]byte, 32)) + `"}`,
		"binary": "",
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			answers := make(chan error, 4)
			h.connectHook = func(c *websocket.Conn, _ net.Conn, r *http.Request) {
				ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
				defer cancel()
				var err error
				if frame == "" {
					err = c.Write(ctx, websocket.MessageBinary, make([]byte, 32))
				} else {
					err = c.Write(ctx, websocket.MessageText, []byte(frame))
				}
				if err != nil {
					answers <- err
					return
				}
				kind, b, err := c.Read(ctx)
				if err == nil {
					err = errors.New("agent answered: " + kind.String() + " " + string(b))
				} else if websocket.CloseStatus(err) == -1 {
					err = errors.New("agent did not close: " + err.Error())
				} else {
					err = nil
				}
				answers <- err
			}
			runAgent(t, h, nil)
			if err := waitFor(t, answers, "agent's answer"); err != nil {
				t.Fatal(err)
			}
			if err := waitFor(t, answers, "second attempt"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// A hub that drops the connection is dialled again, with backoff.
func TestReconnectAfterHubDrops(t *testing.T) {
	h := startHub(t)
	runAgent(t, h, nil)
	for i := range 3 {
		hc := waitFor(t, h.controls, "control connection")
		waitFor(t, h.hellos, "hello")
		if i%2 == 0 {
			hc.c.Close(websocket.StatusGoingAway, "")
		} else {
			hc.c.CloseNow()
		}
	}
	hc := waitFor(t, h.controls, "control connection after drops")
	send(t, hc, agentproto.Frame{Type: "list", ID: "z"})
	if got := receive(t, hc); got.ID != "z" {
		t.Fatal(got)
	}
}

// 1 s doubling to 60 s; jitter takes up to half of each delay off.
func TestBackoff(t *testing.T) {
	a, err := New(Config{Hub: "https://hub.invalid", Machine: "alpha", Key: newKey(t)})
	if err != nil {
		t.Fatal(err)
	}
	full := []time.Duration{1, 2, 4, 8, 16, 32, 60, 60, 60}
	for i, want := range full {
		a.config.Jitter = func(n int64) int64 { return 0 }
		if got := a.backoff(i); got != want*time.Second {
			t.Fatalf("attempt %d: %v, want %v", i, got, want*time.Second)
		}
		a.config.Jitter = func(n int64) int64 { return n - 1 }
		if got := a.backoff(i); got <= want*time.Second/2 || got > want*time.Second {
			t.Fatalf("attempt %d jittered: %v", i, got)
		}
	}
	a.config.Jitter = func(n int64) int64 { return 0 }
	if got := a.backoff(1000); got != 60*time.Second {
		t.Fatal("overflow", got)
	}
}

// A hub that stops reading cannot hold the agent's stop: the close handshake
// gets closeWindow, then the transport is dropped.
func TestStopIsBoundedWithSilentHub(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, agentproto.Frame{Type: "list", ID: "1"})
	receive(t, hc) // the agent is serving; from here the fake hub never reads
	started := time.Now()
	r.stop(t)
	if d := time.Since(started); d > 3*time.Second {
		t.Fatalf("stop took %v with a silent hub", d)
	}
}

// After a hello, anything but a bare ready is refused: the agent hangs up and retries.
func TestNotReadyRefused(t *testing.T) {
	for name, frame := range map[string]string{
		"extra": `{"type":"ready","id":"1"}`,
		"list":  `{"type":"list","id":"1"}`,
		"json":  `{`,
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			answers := make(chan error, 4)
			h.connectHook = func(c *websocket.Conn, _ net.Conn, r *http.Request) {
				ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
				defer cancel()
				if _, f, err := challenge(ctx, c); err != nil || f.Type != "hello" {
					answers <- errors.New("no hello")
					return
				}
				if err := c.Write(ctx, websocket.MessageText, []byte(frame)); err != nil {
					answers <- err
					return
				}
				_, b, err := c.Read(ctx)
				switch {
				case err == nil:
					answers <- errors.New("agent answered: " + string(b))
				case websocket.CloseStatus(err) != websocket.StatusPolicyViolation:
					answers <- errors.New("agent did not refuse: " + err.Error())
				default:
					answers <- nil
				}
			}
			runAgent(t, h, nil)
			if err := waitFor(t, answers, "agent's answer"); err != nil {
				t.Fatal(err)
			}
			if err := waitFor(t, answers, "second attempt"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// A hub that took the agent ("ready") but no longer answers on the link, as
// after a restart behind a relayed path, is noticed by the heartbeat: the
// agent drops the connection and dials again within one interval and timeout.
func TestSilentHubIsDropped(t *testing.T) {
	h := startHub(t)
	const interval, timeout = 200 * time.Millisecond, 200 * time.Millisecond
	runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = interval, timeout })
	waitFor(t, h.controls, "control connection") // the hub never reads it: no pong comes back
	started := time.Now()
	waitFor(t, h.controls, "control connection after the silent one")
	// One interval and one timeout, plus the test agent's backoff and slack.
	if d := time.Since(started); d > interval+timeout+500*time.Millisecond {
		t.Fatalf("reconnected only after %v", d)
	}
}

// A hub that answers pings keeps the connection: no reconnect, requests work.
func TestAnsweringHubIsKept(t *testing.T) {
	h := startHub(t)
	runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = 50*time.Millisecond, 100*time.Millisecond })
	hc := waitFor(t, h.controls, "control connection")
	frames := make(chan agentproto.Frame, 8)
	go func() {
		// Reading answers the agent's pings.
		for {
			_, b, err := hc.c.Read(hc.ctx)
			if err != nil {
				close(frames)
				return
			}
			if f, err := agentproto.Decode(b); err == nil {
				frames <- f
			}
		}
	}()
	select {
	case <-h.controls:
		t.Fatal("the agent dropped a hub that answers its pings")
	case <-time.After(time.Second):
	}
	send(t, hc, agentproto.Frame{Type: "list", ID: "after-pings"})
	if f := waitFor(t, frames, "list result"); f.ID != "after-pings" || f.Error != "" {
		t.Fatalf("after pings: %+v", f)
	}
}

// The heartbeat defaults: a ping every 15 s, answered within 10 s.
func TestHeartbeatDefaults(t *testing.T) {
	a, err := New(Config{Hub: "https://hub.example", Machine: "alpha", Key: newKey(t)})
	if err != nil {
		t.Fatal(err)
	}
	if a.config.PingInterval != 15*time.Second || a.config.PingTimeout != 10*time.Second {
		t.Fatal("heartbeat", a.config.PingInterval, a.config.PingTimeout)
	}
}
