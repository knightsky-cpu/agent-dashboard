package agent

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/term"

	"github.com/coder/websocket"
)

const streamID = "c3RyZWFtLWlkLTAwMDAwMQ"

// attached runs an agent with lab-term-1 present and attaches it; it returns
// the hub's end of the verified stream.
func attached(t *testing.T, h *fakeHub, tweak func(*Config)) (*running, *hubConn, *hubStream) {
	t.Helper()
	r := runAgent(t, h, tweak)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "s1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
	hs := waitFor(t, h.streams, "verified stream")
	if res := receive(t, hc); res.Type != "result" || res.ID != "s1" || res.Error != "" {
		t.Fatalf("attach result %+v", res)
	}
	return r, hc, hs
}

func streamWrite(t *testing.T, hs *hubStream, kind websocket.MessageType, b []byte) {
	t.Helper()
	if err := hs.c.Write(hs.ctx, kind, b); err != nil {
		t.Fatal("hub stream write", err)
	}
}

func streamRead(t *testing.T, hs *hubStream, n int) []byte {
	t.Helper()
	ctx, cancel := context.WithTimeout(hs.ctx, 10*time.Second)
	defer cancel()
	var got []byte
	for len(got) < n {
		kind, b, err := hs.c.Read(ctx)
		if err != nil || kind != websocket.MessageBinary {
			t.Fatal("hub stream read", kind, err)
		}
		got = append(got, b...)
		hs.got += int64(len(b))
		if hs.got-hs.acked >= 64<<10 { // FT2b: ack as the hub does
			hs.acked = hs.got
			streamWrite(t, hs, websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ack", Bytes: uint64(hs.got)}))
		}
	}
	return got
}

// streamClosed waits for the agent to end the stream and returns its close code.
func streamClosed(t *testing.T, hs *hubStream) websocket.StatusCode {
	t.Helper()
	ctx, cancel := context.WithTimeout(hs.ctx, 10*time.Second)
	defer cancel()
	for {
		_, _, err := hs.c.Read(ctx)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("stream still open")
			}
			return websocket.CloseStatus(err)
		}
	}
}

func closedWithin(t *testing.T, e *echoTerminal, what string) {
	t.Helper()
	select {
	case <-e.closed:
	case <-time.After(10 * time.Second):
		t.Fatal(what)
	}
}

// The stream answer is exactly type, machine, stream and a signature the hub
// verifies (agentproto.Verify, purpose stream, with the stream id); the PTY
// starts on the first resize with the shells attach argv; bytes pass both ways.
func TestAttachStream(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	if want := (agentproto.Frame{Type: "stream", Machine: "alpha", Stream: streamID, Signature: hs.frame.Signature}); !reflect.DeepEqual(hs.frame, want) {
		t.Fatalf("stream frame %+v", hs.frame)
	}
	select {
	case <-r.starts.terms:
		t.Fatal("PTY started before the first resize")
	case <-time.After(50 * time.Millisecond):
	}
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":37,"cols":121}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	r.starts.mu.Lock()
	argv, opts := r.starts.argv[0], r.starts.opts[0]
	r.starts.mu.Unlock()
	if !reflect.DeepEqual(argv, []string{"/fake/tmux", "attach-session", "-t", "$1"}) || opts.Rows != 37 || opts.Cols != 121 {
		t.Fatalf("start %q %+v", argv, opts)
	}
	data := []byte{0, 13, 10, 0xf0, 0x9f, 0x98, 0x80, 255}
	streamWrite(t, hs, websocket.MessageBinary, data)
	if got := streamRead(t, hs, len(data)); !bytes.Equal(got, data) {
		t.Fatalf("echo %v", got)
	}
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":50,"cols":200}`))
	streamWrite(t, hs, websocket.MessageBinary, []byte("x"))
	streamRead(t, hs, 1) // the resize was handled before this byte
	e.mu.Lock()
	sizes := append([][2]uint16(nil), e.sizes...)
	e.mu.Unlock()
	if !reflect.DeepEqual(sizes, [][2]uint16{{50, 200}}) {
		t.Fatal("resize", sizes)
	}
	// The hub ending the stream ends the PTY.
	hs.c.Close(websocket.StatusNormalClosure, "")
	closedWithin(t, e, "hub close did not close the PTY")
}

// The shell ending ends the stream.
func TestStreamEndsWithTerminal(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	e.Close()
	if code := streamClosed(t, hs); code != websocket.StatusNormalClosure {
		t.Fatal("close code", code)
	}
}

// Input before the first resize, a malformed control or a frame the protocol
// refuses ends the stream; nothing reaches a PTY.
func TestStreamRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		resizeFirst bool
		kind        websocket.MessageType
		b           string
	}{
		"input first": {false, websocket.MessageBinary, "ls\r"},
		"rows 0":      {false, websocket.MessageText, `{"type":"resize","rows":0,"cols":80}`},
		"cols 1001":   {false, websocket.MessageText, `{"type":"resize","rows":24,"cols":1001}`},
		"rows 1001":   {false, websocket.MessageText, `{"type":"resize","rows":1001,"cols":80}`},
		"cols 0":      {false, websocket.MessageText, `{"type":"resize","rows":24,"cols":0}`},
		"extra":       {false, websocket.MessageText, `{"type":"resize","id":"1","rows":24,"cols":80}`},
		"unknown":     {false, websocket.MessageText, `{"type":"resize","rows":24,"cols":80,"x":1}`},
		"type":        {false, websocket.MessageText, `{"type":"list","id":"1"}`},
		"json":        {false, websocket.MessageText, `{`},
		"later bad":   {true, websocket.MessageText, `{"type":"resize","rows":-1,"cols":80}`},
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			r, _, hs := attached(t, h, nil)
			var e *echoTerminal
			if c.resizeFirst {
				streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
				e = waitFor(t, r.starts.terms, "PTY start")
			}
			streamWrite(t, hs, c.kind, []byte(c.b))
			if code := streamClosed(t, hs); code != websocket.StatusPolicyViolation {
				t.Fatal("close code", code)
			}
			if e != nil {
				closedWithin(t, e, "PTY left open")
			} else {
				select {
				case <-r.starts.terms:
					t.Fatal("a PTY started")
				default:
				}
			}
		})
	}
}

func TestAttachUnavailable(t *testing.T) {
	h := startHub(t)
	h.refuseStreams.Store(true)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "s1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
	if res := receive(t, hc); res.Error != "unavailable" {
		t.Fatalf("refused stream: %+v", res)
	}
	send(t, hc, agentproto.Frame{Type: "list", ID: "s2"})
	if res := receive(t, hc); res.ID != "s2" {
		t.Fatal("control connection lost", res)
	}
}

// Stopping the agent ends its streams. (Until FT2c a stream also outlived
// its control connection; it now ends with it: review 201 F5,
// TestFT2cStreamEndsWithItsControlLink.)
func TestStopEndsStreams(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`))
	e := waitFor(t, r.starts.terms, "PTY start")
	streamWrite(t, hs, websocket.MessageBinary, []byte("still"))
	if got := streamRead(t, hs, 5); string(got) != "still" {
		t.Fatal(string(got))
	}
	stopped := make(chan struct{})
	go func() { r.stop(t); close(stopped) }()
	if code := streamClosed(t, hs); code != websocket.StatusGoingAway {
		t.Fatal("close code", code)
	}
	closedWithin(t, e, "stop left the PTY open")
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("Run did not return")
	}
}

// One end-to-end run through a real PTY (never tmux): a raw cat echoes bytes.
func TestStreamRealPTY(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, func(c *Config) {
		c.Start = func(ctx context.Context, argv []string, o term.Options) (Terminal, error) {
			if len(argv) != 4 || argv[0] != "/fake/tmux" || argv[3] != "$1" { // FT2b: by tmux's own session id
				return nil, errors.New("unexpected argv")
			}
			return term.Start(ctx, []string{"/bin/sh", "-c", "stty raw -echo -opost; printf ready; cat"}, o)
		}
	})
	_ = r
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":37,"cols":121}`))
	if got := streamRead(t, hs, 5); string(got) != "ready" {
		t.Fatalf("ready %q", got)
	}
	data := []byte{0, 13, 10, 0xf0, 0x9f, 0x98, 0x80, 255}
	streamWrite(t, hs, websocket.MessageBinary, data)
	if got := streamRead(t, hs, len(data)); !bytes.Equal(got, data) {
		t.Fatalf("echo %v", got)
	}
	hs.c.Close(websocket.StatusNormalClosure, "")
}
