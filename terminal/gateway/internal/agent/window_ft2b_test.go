package agent

import (
	"context"
	"io"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

// Pass FT2b, review 198 F1, the agent leg: the agent keeps at most 256 KiB
// of a stream's output unacked by the hub, and ends a stream whose acks are
// malformed, beyond what it sent, or decreasing.

// floodPTY prints zeros as fast as it is read, until closed.
type floodPTY struct {
	read   atomic.Int64
	closed chan struct{}
	once   atomicOnce
}

type atomicOnce struct{ done atomic.Bool }

func newFloodPTY() *floodPTY { return &floodPTY{closed: make(chan struct{})} }
func (f *floodPTY) Read(b []byte) (int, error) {
	select {
	case <-f.closed:
		return 0, io.EOF
	default:
	}
	clear(b)
	f.read.Add(int64(len(b)))
	return len(b), nil
}
func (f *floodPTY) Write(b []byte) (int, error) { return len(b), nil }
func (f *floodPTY) Resize(uint16, uint16) error { return nil }
func (f *floodPTY) Close() error {
	if f.once.done.CompareAndSwap(false, true) {
		close(f.closed)
	}
	return nil
}

func floodAttached(t *testing.T) (*hubStream, *floodPTY) {
	t.Helper()
	pty := newFloodPTY()
	h := startHub(t)
	_, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(context.Context, []string, term.Options) (Terminal, error) { return pty, nil }
	})
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	return hs, pty
}

// readAll counts the output that reaches the hub for d, never acking.
func readFor(hs *hubStream, d time.Duration, got *atomic.Int64) {
	go func() {
		for {
			_, b, err := hs.c.Read(hs.ctx)
			if err != nil {
				return
			}
			got.Add(int64(len(b)))
		}
	}()
	time.Sleep(d)
}

func ack(t *testing.T, hs *hubStream, n int64) {
	t.Helper()
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"ack","bytes":`+strconv.FormatInt(n, 10)+`}`))
}

func TestFT2bAgentKeepsAtMostTheWindowUnacked(t *testing.T) {
	hs, _ := floodAttached(t)
	var got atomic.Int64
	readFor(hs, time.Second, &got)
	first := got.Load()
	if first == 0 || first > 256<<10 {
		t.Fatalf("the hub got %d bytes with no ack", first)
	}
	ack(t, hs, first)
	time.Sleep(time.Second)
	if second := got.Load(); second <= first || second > first+256<<10 {
		t.Fatalf("the hub got %d after an ack of %d", second, first)
	}
}

func TestFT2bAgentEndsAStreamOnABadAck(t *testing.T) {
	for name, bad := range map[string]string{
		"beyond what was sent": `{"type":"ack","bytes":` + strconv.Itoa(256<<10+1) + `}`,
		"decreasing":           `{"type":"ack","bytes":0}`,
		"negative":             `{"type":"ack","bytes":-1}`,
		"with rows":            `{"type":"ack","bytes":1,"rows":1}`,
		"with a name":          `{"type":"ack","bytes":1,"name":"lab-term-1"}`,
		"fraction":             `{"type":"ack","bytes":1.5}`,
	} {
		t.Run(name, func(t *testing.T) {
			hs, pty := floodAttached(t)
			var got int64
			for got < 64<<10 {
				_, b, err := hs.c.Read(hs.ctx)
				if err != nil {
					t.Fatal(err)
				}
				got += int64(len(b))
			}
			if name == "decreasing" {
				ack(t, hs, 10)
			}
			streamWrite(t, hs, websocket.MessageText, []byte(bad))
			if code := streamClosed(t, hs); code != websocket.StatusPolicyViolation {
				t.Fatal("close code", code)
			}
			select {
			case <-pty.closed:
			case <-time.After(5 * time.Second):
				t.Fatal("the PTY stayed open")
			}
		})
	}
}

// An ack of everything so far, repeated, is fine, and the stream goes on.
func TestFT2bAgentTakesARepeatedAck(t *testing.T) {
	hs, _ := floodAttached(t)
	var got int64
	for got < 64<<10 {
		_, b, err := hs.c.Read(hs.ctx)
		if err != nil {
			t.Fatal(err)
		}
		got += int64(len(b))
	}
	ack(t, hs, got)
	ack(t, hs, got)
	streamWrite(t, hs, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ack", Bytes: uint64(got)}))
	for more := int64(0); more < 512<<10; {
		_, b, err := hs.c.Read(hs.ctx)
		if err != nil {
			t.Fatal(err)
		}
		more += int64(len(b))
		got += int64(len(b))
		if more%(64<<10) < int64(len(b)) {
			ack(t, hs, got)
		}
	}
}
