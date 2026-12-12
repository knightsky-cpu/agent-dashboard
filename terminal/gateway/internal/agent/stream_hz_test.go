package agent

import (
	"context"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// floodTerminal is a PTY that never stops printing: every Read returns a full
// block at once. Close ends it and is counted.
type floodTerminal struct {
	closed chan struct{}
	once   sync.Once
}

func (f *floodTerminal) Read(b []byte) (int, error) {
	select {
	case <-f.closed:
		return 0, os.ErrClosed
	default:
	}
	for i := range b {
		b[i] = 'x'
	}
	return len(b), nil
}
func (f *floodTerminal) Write(b []byte) (int, error) { return len(b), nil }
func (f *floodTerminal) Resize(uint16, uint16) error { return nil }
func (f *floodTerminal) Close() error {
	f.once.Do(func() { close(f.closed) })
	return nil
}

// stallConn is the agent's end of one socket whose peer has stopped reading:
// once armed, every Write blocks until the connection is closed, as a write
// into a full socket does. (Real socket buffers cannot make this
// deterministic: some systems absorb more than the stream's whole 256 KiB
// output window.)
type stallConn struct {
	net.Conn
	armed  *atomic.Bool
	closed chan struct{}
	once   sync.Once
}

func (s *stallConn) Write(b []byte) (int, error) {
	if s.armed.Load() {
		<-s.closed
		return 0, net.ErrClosed
	}
	return s.Conn.Write(b)
}

func (s *stallConn) Close() error {
	s.once.Do(func() { close(s.closed) })
	return s.Conn.Close()
}

// HZ FT2-203-F2 (M42): an agent stream whose hub stops reading, with the
// socket still open, ends at the agent's write deadline (writeTimeout, 10 s)
// and releases the PTY and the slot. The heartbeat is made too slow to be
// the one that ends the stream. Dial 1 is the control link, dial 2 the
// stream.
func TestHZStreamWriteDeadlineEndsAStalledHub(t *testing.T) {
	if testing.Short() {
		t.Skip("waits out the 10 s write deadline")
	}
	h := startHub(t)
	flood := &floodTerminal{closed: make(chan struct{})}
	var armed atomic.Bool
	var dials atomic.Int64
	r, _, hs := attached(t, h, func(c *Config) {
		c.PingInterval, c.PingTimeout = time.Hour, time.Hour
		client := *c.Client
		transport := client.Transport.(*http.Transport).Clone()
		transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err != nil || dials.Add(1) != 2 {
				return conn, err
			}
			return &stallConn{Conn: conn, armed: &armed, closed: make(chan struct{})}, nil
		}
		client.Transport = transport
		c.Client = &client
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return flood, nil }
	})
	armed.Store(true)
	// The hub asks for the PTY; the agent's output now goes nowhere.
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	began := time.Now()
	select {
	case <-flood.closed:
	case <-time.After(25 * time.Second):
		t.Fatal("the agent kept a stream whose hub reads nothing")
	}
	if d := time.Since(began); d < 8*time.Second {
		t.Fatalf("the stream ended after %v, before the write deadline", d)
	}
	slotsFree(t, r.agent, 5*time.Second)
}
