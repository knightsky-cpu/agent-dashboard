package wsterm

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type testGate struct{ valid atomic.Bool }

func (g *testGate) Allowed(id string) bool { return id == "session-a" && g.valid.Load() }

type testTerminal struct {
	reader *io.PipeReader
	writer *io.PipeWriter
	mu     sync.Mutex
	input  bytes.Buffer
	inputs chan struct{}
	sizes  chan [2]uint16
	once   sync.Once
}

func newTerminal(t *testing.T) *testTerminal {
	t.Helper()
	r, w := io.Pipe()
	terminal := &testTerminal{reader: r, writer: w, inputs: make(chan struct{}, 16), sizes: make(chan [2]uint16, 16)}
	t.Cleanup(func() { terminal.Close() })
	return terminal
}
func (f *testTerminal) Read(b []byte) (int, error) { return f.reader.Read(b) }
func (f *testTerminal) Write(b []byte) (int, error) {
	f.mu.Lock()
	n, err := f.input.Write(b)
	f.mu.Unlock()
	f.inputs <- struct{}{}
	return n, err
}
func (f *testTerminal) Resize(rows, cols uint16) error { f.sizes <- [2]uint16{rows, cols}; return nil }
func (f *testTerminal) Close() error {
	f.once.Do(func() { f.writer.Close(); f.reader.Close() })
	return nil
}
func (f *testTerminal) inputBytes() []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]byte(nil), f.input.Bytes()...)
}

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func setup(t *testing.T, terminal Terminal) (*Bridge, *testGate, string) {
	t.Helper()
	gate := &testGate{}
	gate.valid.Store(true)
	var bridge *Bridge
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { bridge.Handler("session-a", terminal).ServeHTTP(w, r) }))
	var err error
	bridge, err = New(server.URL, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := bridge.Shutdown(ctx); err != nil {
			t.Errorf("shutdown: %v", err)
		}
		server.Close()
	})
	return bridge, gate, server.URL
}

func dial(t *testing.T, origin string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{origin}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	return c
}

func awaitInput(t *testing.T, f *testTerminal) {
	t.Helper()
	select {
	case <-f.inputs:
	case <-time.After(time.Second):
		t.Fatal("input did not reach terminal")
	}
}
func wantClose(t *testing.T, c *websocket.Conn, want websocket.StatusCode) {
	t.Helper()
	_, _, err := c.Read(testContext(t))
	if websocket.CloseStatus(err) != want {
		t.Fatalf("close = %v; want %v", err, want)
	}
}

func TestBinarySplitBytesBothDirectionsAndBatching(t *testing.T) {
	terminal := newTerminal(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	chunks := [][]byte{{0xf0}, {0x9f, 0x98}, {0x80, 0, 0xff}, {13, 10}}
	var want []byte
	for _, chunk := range chunks {
		want = append(want, chunk...)
		if err := c.Write(testContext(t), websocket.MessageBinary, chunk); err != nil {
			t.Fatal(err)
		}
		awaitInput(t, terminal)
	}
	if !bytes.Equal(terminal.inputBytes(), want) {
		t.Fatal("input bytes changed")
	}
	go func() {
		for _, chunk := range chunks {
			if _, err := terminal.writer.Write(chunk); err != nil {
				return
			}
		}
	}()
	var output []byte
	frames := 0
	for len(output) < len(want) {
		kind, data, err := c.Read(testContext(t))
		if err != nil {
			t.Fatal(err)
		}
		if kind != websocket.MessageBinary {
			t.Fatal("output is not binary")
		}
		output = append(output, data...)
		frames++
	}
	if !bytes.Equal(output, want) {
		t.Fatal("output bytes changed")
	}
	if frames >= len(chunks) {
		t.Fatal("small output reads were not batched")
	}
}

func TestResizeSeparateFromBinaryData(t *testing.T) {
	terminal := newTerminal(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	if err := c.Write(testContext(t), websocket.MessageText, []byte(`{"type":"resize","rows":37,"cols":121}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case size := <-terminal.sizes:
		if size != [2]uint16{37, 121} {
			t.Fatal("wrong dimensions")
		}
	case <-time.After(time.Second):
		t.Fatal("missing resize")
	}
	if len(terminal.inputBytes()) != 0 {
		t.Fatal("control message reached the terminal input")
	}
}

func TestGateBeforeNextInput(t *testing.T) {
	terminal := newTerminal(t)
	_, gate, origin := setup(t, terminal)
	c := dial(t, origin)
	if err := c.Write(testContext(t), websocket.MessageBinary, []byte("first")); err != nil {
		t.Fatal(err)
	}
	awaitInput(t, terminal)
	gate.valid.Store(false)
	_ = c.Write(testContext(t), websocket.MessageBinary, []byte("forbidden"))
	wantClose(t, c, websocket.StatusPolicyViolation)
	if string(terminal.inputBytes()) != "first" {
		t.Fatal("revoked input reached terminal")
	}
}

func TestGateBeforeNextOutput(t *testing.T) {
	terminal := newTerminal(t)
	_, gate, origin := setup(t, terminal)
	c := dial(t, origin)
	gate.valid.Store(false)
	go terminal.writer.Write([]byte("forbidden"))
	wantClose(t, c, websocket.StatusPolicyViolation)
}

func TestEndClosesIdleSocketsImmediately(t *testing.T) {
	terminal := newTerminal(t)
	bridge, gate, origin := setup(t, terminal)
	c := dial(t, origin)
	gate.valid.Store(false)
	bridge.End("session-a")
	wantClose(t, c, websocket.StatusPolicyViolation)
}

func TestShutdownGoingAway(t *testing.T) {
	terminal := newTerminal(t)
	bridge, _, origin := setup(t, terminal)
	c := dial(t, origin)
	done := make(chan error, 1)
	go func() { done <- bridge.Shutdown(testContext(t)) }()
	wantClose(t, c, websocket.StatusGoingAway)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestEOFNormalCloseFlushesTail(t *testing.T) {
	terminal := newTerminal(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	go func() { terminal.writer.Write([]byte("last")); terminal.writer.Close() }()
	kind, data, err := c.Read(testContext(t))
	if err != nil || kind != websocket.MessageBinary || string(data) != "last" {
		t.Fatalf("tail = %q, %v", data, err)
	}
	wantClose(t, c, websocket.StatusNormalClosure)
}

func TestOversizedMessage(t *testing.T) {
	terminal := newTerminal(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	_ = c.Write(testContext(t), websocket.MessageBinary, make([]byte, 65537))
	wantClose(t, c, websocket.StatusMessageTooBig)
	if len(terminal.inputBytes()) != 0 {
		t.Fatal("oversized data reached terminal")
	}
}

func TestExactOriginRequired(t *testing.T) {
	for _, bad := range []string{"", "http://other.example:8888", "same-host-wrong-scheme", "same-host-wrong-port", "duplicate"} {
		t.Run(bad, func(t *testing.T) {
			terminal := newTerminal(t)
			_, _, origin := setup(t, terminal)
			header := http.Header{}
			switch bad {
			case "":
			case "same-host-wrong-scheme":
				header["Origin"] = []string{strings.Replace(origin, "http:", "https:", 1)}
			case "same-host-wrong-port":
				header["Origin"] = []string{"http://127.0.0.1:1"}
			case "duplicate":
				header["Origin"] = []string{origin, origin}
			default:
				header["Origin"] = []string{bad}
			}
			c, response, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: header})
			if c != nil {
				c.CloseNow()
			}
			if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
				t.Fatal("non-exact origin was accepted")
			}
		})
	}
}

func TestInvalidResizeIsPolicyViolation(t *testing.T) {
	for _, message := range []string{`[]`, `null`, `{"type":"resize","rows":0,"cols":80}`, `{"type":"resize","rows":24,"cols":65536}`, `{"type":"resize","rows":1001,"cols":80}`, `{"type":"resize","rows":24,"cols":1001}`, `{"type":"resize","rows":65535,"cols":65535}`, `{"type":"resize","rows":24,"cols":80,"extra":1}`, `{"type":"other","rows":24,"cols":80}`, `{"type":"resize","rows":24,"cols":80} {}`} {
		t.Run(message, func(t *testing.T) {
			terminal := newTerminal(t)
			_, _, origin := setup(t, terminal)
			c := dial(t, origin)
			_ = c.Write(testContext(t), websocket.MessageText, []byte(message))
			wantClose(t, c, websocket.StatusPolicyViolation)
			select {
			case <-terminal.sizes:
				t.Fatal("invalid control applied")
			default:
			}
		})
	}
}

type floodTerminal struct {
	count  atomic.Int64
	total  int64
	closed atomic.Bool
}

func (f *floodTerminal) Read(buffer []byte) (int, error) {
	if f.closed.Load() {
		return 0, io.EOF
	}
	left := f.total - f.count.Load()
	if left == 0 {
		return 0, io.EOF
	}
	n := len(buffer)
	if int64(n) > left {
		n = int(left)
	}
	clear(buffer[:n])
	f.count.Add(int64(n))
	return n, nil
}
func (f *floodTerminal) Write(buffer []byte) (int, error) { return len(buffer), nil }
func (f *floodTerminal) Resize(uint16, uint16) error      { return nil }
func (f *floodTerminal) Close() error                     { f.closed.Store(true); return nil }

func TestSlowSocketBackpressuresTerminalReader(t *testing.T) {
	terminal := &floodTerminal{total: 50 * 1024 * 1024}
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	c.SetReadLimit(65536)
	time.Sleep(150 * time.Millisecond)
	if count := terminal.count.Load(); count == 0 || count > 16*1024*1024 {
		t.Fatalf("read-ahead while client stopped = %d", count)
	}
	var total int64
	a := ackerFor(c) // FT2b: the page acks what it reads
	for {
		kind, data, err := a.read(testContext(t))
		if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if kind != websocket.MessageBinary || len(data) > 65536 {
			t.Fatal("invalid output frame")
		}
		for _, b := range data {
			if b != 0 {
				t.Fatal("flood bytes changed")
			}
		}
		total += int64(len(data))
	}
	if total != terminal.total {
		t.Fatalf("flood bytes = %d; want %d", total, terminal.total)
	}
}

func TestRevokedDuringFragmentedMessage(t *testing.T) {
	terminal := newTerminal(t)
	_, gate, origin := setup(t, terminal)
	c := dial(t, origin)
	writer, err := c.Writer(testContext(t), websocket.MessageBinary)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write([]byte("before")); err != nil {
		t.Fatal(err)
	}
	gate.valid.Store(false)
	_, _ = writer.Write([]byte("after"))
	_ = writer.Close()
	wantClose(t, c, websocket.StatusPolicyViolation)
	if len(terminal.inputBytes()) != 0 {
		t.Fatal("fragmented revoked data reached terminal")
	}
}

type partialTerminal struct {
	*testTerminal
	gate *testGate
}

func (f *partialTerminal) Write(buffer []byte) (int, error) {
	n, err := f.testTerminal.Write(buffer[:1])
	f.gate.valid.Store(false)
	return n, err
}

func TestGateRecheckedBeforePartialWrite(t *testing.T) {
	terminal := &partialTerminal{testTerminal: newTerminal(t)}
	_, gate, origin := setup(t, terminal)
	terminal.gate = gate
	c := dial(t, origin)
	_ = c.Write(testContext(t), websocket.MessageBinary, []byte("ab"))
	wantClose(t, c, websocket.StatusPolicyViolation)
	if string(terminal.inputBytes()) != "a" {
		t.Fatal("second partial write bypassed revocation")
	}
}

func TestInvalidConfiguration(t *testing.T) {
	gate := &testGate{}
	for _, origin := range []string{"", "terminal.example", "ftp://terminal.example", "https://*.example", "https://terminal.example/path", "https://terminal.example?q=x", "https://user@terminal.example", "https://terminal.example#x"} {
		if _, err := New(origin, gate); err == nil {
			t.Fatalf("accepted non-origin configuration %q", origin)
		}
	}
	if _, err := New("https://terminal.example", nil); err == nil {
		t.Fatal("accepted missing gate")
	}
}

func TestRevokedResizeNeverApplied(t *testing.T) {
	terminal := newTerminal(t)
	_, gate, origin := setup(t, terminal)
	c := dial(t, origin)
	if err := c.Write(testContext(t), websocket.MessageBinary, []byte("first")); err != nil {
		t.Fatal(err)
	}
	awaitInput(t, terminal)
	gate.valid.Store(false)
	_ = c.Write(testContext(t), websocket.MessageText, []byte(`{"type":"resize","rows":40,"cols":100}`))
	wantClose(t, c, websocket.StatusPolicyViolation)
	select {
	case <-terminal.sizes:
		t.Fatal("revoked resize applied")
	default:
	}
}

type revokedTailTerminal struct {
	*testTerminal
	gate    *testGate
	release chan struct{}
	once    sync.Once
}

func (f *revokedTailTerminal) Read(b []byte) (int, error) {
	<-f.release
	f.gate.valid.Store(false)
	return copy(b, "forbidden"), io.EOF
}
func (f *revokedTailTerminal) Close() error {
	f.once.Do(func() { close(f.release) })
	return f.testTerminal.Close()
}
func TestGateBeforeOutputEOFTail(t *testing.T) {
	terminal := &revokedTailTerminal{testTerminal: newTerminal(t), release: make(chan struct{})}
	_, gate, origin := setup(t, terminal)
	terminal.gate = gate
	c := dial(t, origin)
	if err := c.Write(testContext(t), websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	awaitInput(t, terminal.testTerminal)
	// No further client frame: the output flush alone must refuse this tail.
	terminal.once.Do(func() { close(terminal.release) })
	wantClose(t, c, websocket.StatusPolicyViolation)
}

func TestSingleAttachConflict(t *testing.T) {
	terminal := newTerminal(t)
	gate := &testGate{}
	gate.valid.Store(true)
	var handler http.Handler
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { handler.ServeHTTP(w, r) }))
	bridge, err := New(server.URL, gate)
	if err != nil {
		t.Fatal(err)
	}
	handler = bridge.Handler("session-a", terminal)
	defer server.Close()
	defer bridge.Shutdown(testContext(t))
	_ = dial(t, server.URL)
	second, response, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{server.URL}}})
	if second != nil {
		second.CloseNow()
	}
	if err == nil || response == nil || response.StatusCode != http.StatusConflict {
		t.Fatal("second attachment not refused with 409")
	}
}

func TestStalledPeerShutdownBound(t *testing.T) {
	for _, flood := range []bool{false, true} {
		t.Run(strconv.FormatBool(flood), func(t *testing.T) {
			var terminal Terminal = newTerminal(t)
			if flood {
				terminal = &floodTerminal{total: 50 * 1024 * 1024}
			}
			bridge, _, origin := setup(t, terminal)
			_ = dial(t, origin)
			// Intentionally never read: the peer cannot complete the close handshake.
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if err := bridge.Shutdown(ctx); err != nil {
				t.Fatalf("stalled peer held Shutdown: %v", err)
			}
		})
	}
}

type inputStoppedTerminal struct {
	*testTerminal
	stopped chan struct{}
	once    sync.Once
}

func (f *inputStoppedTerminal) Close() error {
	f.once.Do(func() { close(f.stopped) })
	return f.testTerminal.Close()
}

// Lead-run: the real library must also abort its handshake when readInput
// has already returned and a peer never reads the policy close.
func TestStalledPeerAfterInputStopBoundsShutdown(t *testing.T) {
	terminal := &inputStoppedTerminal{testTerminal: newTerminal(t), stopped: make(chan struct{})}
	bridge, _, origin := setup(t, terminal)
	c := dial(t, origin)
	if err := c.Write(testContext(t), websocket.MessageText, []byte(`{"type":"resize","rows":0,"cols":0}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-terminal.stopped:
	case <-time.After(time.Second):
		t.Fatal("input did not initiate policy close")
	}
	// Deliberately no c.Read: cancellation alone cannot finish this handshake.
	ctx, cancel := context.WithTimeout(context.Background(), 750*time.Millisecond)
	defer cancel()
	if err := bridge.Shutdown(ctx); err != nil {
		t.Fatalf("stopped input held handler/Shutdown past close window: %v", err)
	}
}

func TestBinaryMessagesThrough64KiBAccepted(t *testing.T) {
	terminal := newTerminal(t)
	_, _, origin := setup(t, terminal)
	c := dial(t, origin)
	var want []byte
	for _, size := range []int{32769, 65536} {
		data := bytes.Repeat([]byte{0xa5}, size)
		if err := c.Write(testContext(t), websocket.MessageBinary, data); err != nil {
			t.Fatal(err)
		}
		awaitInput(t, terminal)
		want = append(want, data...)
		if !bytes.Equal(terminal.inputBytes(), want) {
			t.Fatalf("valid binary message of %d bytes was not preserved", size)
		}
	}
}

type shutdownWriter struct {
	http.ResponseWriter
	bridge *Bridge
	done   chan error
}

func (w *shutdownWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		w.done <- w.bridge.Shutdown(ctx)
	}()
	until := time.Now().Add(time.Second)
	for {
		w.bridge.mu.Lock()
		stopped := w.bridge.stopped
		w.bridge.mu.Unlock()
		if stopped {
			break
		}
		if time.Now().After(until) {
			return nil, nil, errors.New("shutdown did not start")
		}
		time.Sleep(time.Millisecond)
	}
	return http.NewResponseController(w.ResponseWriter).Hijack()
}
func TestShutdownDuringAccept(t *testing.T) {
	terminal := newTerminal(t)
	gate := &testGate{}
	gate.valid.Store(true)
	var bridge *Bridge
	done := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridge.Handler("session-a", terminal).ServeHTTP(&shutdownWriter{ResponseWriter: w, bridge: bridge, done: done}, r)
	}))
	var err error
	bridge, err = New(server.URL, gate)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	defer bridge.Shutdown(testContext(t))
	c := dial(t, server.URL)
	wantClose(t, c, websocket.StatusGoingAway)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
