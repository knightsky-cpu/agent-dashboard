package wsterm

import (
	"context"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type fakeConnection struct {
	read  func(context.Context) (websocket.MessageType, []byte, error)
	write func([]byte) error
	close func(websocket.StatusCode) error
}

func (f *fakeConnection) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	return f.read(ctx)
}
func (f *fakeConnection) Write(_ context.Context, _ websocket.MessageType, b []byte) error {
	return f.write(b)
}
func (f *fakeConnection) Close(code websocket.StatusCode, _ string) error { return f.close(code) }

// Models the vendored CloseNow: once Close starts it cannot abort it.
func (f *fakeConnection) CloseNow() error { return nil }

type funcGate func(string) bool

func (f funcGate) Allowed(id string) bool { return f(id) }

func unitSocket(t *testing.T, gate Gate) (*socket, *testTerminal, *fakeConnection, <-chan websocket.StatusCode) {
	t.Helper()
	terminal := newTerminal(t)
	ctx, cancel := context.WithCancel(context.Background())
	codes := make(chan websocket.StatusCode, 1)
	conn := &fakeConnection{read: func(ctx context.Context) (websocket.MessageType, []byte, error) {
		<-ctx.Done()
		return 0, nil, ctx.Err()
	}, write: func([]byte) error { return nil }, close: func(code websocket.StatusCode) error { codes <- code; return nil }}
	s := &socket{bridge: &Bridge{gate: gate}, id: "session-a", terminal: terminal, conn: conn, ctx: ctx, cancel: cancel, stopping: make(chan struct{}), closed: make(chan struct{}), terminalDone: make(chan struct{})}
	t.Cleanup(func() {
		s.stop(websocket.StatusNormalClosure)
		cancel()
		select {
		case <-s.closed:
		case <-time.After(time.Second):
			t.Error("socket cleanup stuck")
		}
	})
	return s, terminal, conn, codes
}
func unitClose(t *testing.T, codes <-chan websocket.StatusCode) {
	t.Helper()
	select {
	case code := <-codes:
		if code != websocket.StatusPolicyViolation {
			t.Fatalf("close=%d", code)
		}
	case <-time.After(time.Second):
		t.Fatal("missing policy close")
	}
}

func TestCloseWindowAbortsStalledHandshake(t *testing.T) {
	s, _, conn, _ := unitSocket(t, funcGate(func(string) bool { return true }))
	release := make(chan struct{})
	var once sync.Once
	defer once.Do(func() { close(release) })
	conn.close = func(websocket.StatusCode) error {
		select {
		case <-s.ctx.Done():
		case <-release:
		}
		return nil
	}
	started := time.Now()
	s.stop(websocket.StatusGoingAway)
	select {
	case <-s.closed:
	case <-time.After(750 * time.Millisecond):
		t.Fatal("stalled close exceeded 250ms window plus scheduling margin")
	}
	if time.Since(started) > 750*time.Millisecond {
		t.Fatal("unbounded close")
	}
}

// Unlike a pending Read(ctx), a close handshake with no reader left is not
// interrupted by cancelling ctx. Removing transport.Close must fail this test.
func TestCloseWindowAfterInputStopsWithoutListener(t *testing.T) {
	s, terminal, conn, codes := unitSocket(t, funcGate(func(string) bool { return true }))
	transport, peer := net.Pipe()
	t.Cleanup(func() { peer.Close(); transport.Close() })
	s.transport = transport
	conn.read = func(context.Context) (websocket.MessageType, []byte, error) {
		return websocket.MessageText, []byte(`{"type":"resize","rows":0,"cols":0}`), nil
	}
	closeCode := conn.close
	conn.close = func(code websocket.StatusCode) error {
		_ = closeCode(code)
		_, err := transport.Read(make([]byte, 1))
		return err
	}
	started := time.Now()
	s.readInput() // Returns before waiting: no Read(ctx) remains to cancel.
	unitClose(t, codes)
	select {
	case <-s.closed:
	case <-time.After(750 * time.Millisecond):
		t.Fatal("transport close did not bound the reader-free handshake")
	}
	if time.Since(started) > 750*time.Millisecond || len(terminal.sizes) != 0 {
		t.Fatal("unbounded close or invalid resize applied")
	}
}

func TestResizeBoundsWithoutListener(t *testing.T) {
	for _, data := range []string{`{"type":"resize","rows":1001,"cols":1}`, `{"type":"resize","rows":1,"cols":1001}`, `{"type":"resize","rows":65535,"cols":65535}`} {
		if _, _, err := resizeMessage([]byte(data)); err == nil {
			t.Errorf("oversized resize accepted: %s", data)
		}
	}
	for _, data := range []string{`{"type":"resize","rows":1,"cols":1}`, `{"type":"resize","rows":1000,"cols":1000}`} {
		if _, _, err := resizeMessage([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
}

// Isolate the read workers so a different worker cannot mask a missing gate.
func TestInputGateSitesWithoutListener(t *testing.T) {
	for _, kind := range []websocket.MessageType{websocket.MessageBinary, websocket.MessageText} {
		t.Run(kind.String(), func(t *testing.T) {
			var calls atomic.Int32
			s, terminal, conn, codes := unitSocket(t, funcGate(func(string) bool { return calls.Add(1) <= 2 }))
			conn.read = func(context.Context) (websocket.MessageType, []byte, error) {
				if kind == websocket.MessageText {
					return kind, []byte(`{"type":"resize","rows":24,"cols":80}`), nil
				}
				return kind, []byte("forbidden"), nil
			}
			s.readInput()
			unitClose(t, codes)
			if len(terminal.inputBytes()) != 0 {
				t.Fatal("revoked bytes reached terminal")
			}
			select {
			case <-terminal.sizes:
				t.Fatal("revoked resize applied")
			default:
			}
		})
	}
}

func TestInputLoopGateWithoutListener(t *testing.T) {
	s, _, conn, codes := unitSocket(t, funcGate(func(string) bool { return false }))
	conn.read = func(context.Context) (websocket.MessageType, []byte, error) {
		t.Error("read attempted after revocation")
		return 0, nil, io.EOF
	}
	s.readInput()
	unitClose(t, codes)
}

func TestOutputReadGateWithoutListener(t *testing.T) {
	s, terminal, _, codes := unitSocket(t, funcGate(func(string) bool { return false }))
	// A returned chunk means Read happened despite the revoked gate.
	terminal.writer.Close()
	chunks := make(chan outputChunk, 1)
	s.readOutput(chunks)
	unitClose(t, codes)
	if len(chunks) != 0 {
		t.Fatal("output read attempted after revocation")
	}
}

func TestOutputFlushGateWithoutListener(t *testing.T) {
	s, _, conn, codes := unitSocket(t, funcGate(func(string) bool { return false }))
	conn.write = func([]byte) error { t.Error("revoked tail reached socket"); return nil }
	chunks := make(chan outputChunk, 1)
	chunks <- outputChunk{data: []byte("tail"), err: io.EOF}
	s.writeOutput(chunks)
	unitClose(t, codes)
}
