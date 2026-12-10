package agent

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// partialHeader is a binary frame header announcing 10 payload bytes that a
// hostile hub never sends: the library's close handshake reads them untimed.
var partialHeader = []byte{0x82, 0x0a}

func writeRaw(t *testing.T, raw net.Conn, b []byte) {
	t.Helper()
	if raw == nil {
		t.Fatal("no hub transport captured")
	}
	if _, err := raw.Write(b); err != nil {
		t.Fatal("hub raw write", err)
	}
}

// dropped waits for the agent to close the transport under the hub: reads
// end with an error that is not the hub's own deadline.
func dropped(t *testing.T, raw net.Conn, within time.Duration) {
	t.Helper()
	raw.SetReadDeadline(time.Now().Add(within))
	b := make([]byte, 4096)
	for {
		if _, err := raw.Read(b); err != nil {
			if errors.Is(err, os.ErrDeadlineExceeded) {
				t.Fatalf("the agent left the socket open for %v", within)
			}
			return
		}
	}
}

func stopWithin(t *testing.T, r *running, within time.Duration) {
	t.Helper()
	started := time.Now()
	r.stop(t)
	if d := time.Since(started); d > within {
		t.Fatalf("stop took %v", d)
	}
}

// F1: a refused frame followed by a frame header whose payload never comes
// cannot hold the agent: it hangs up within its bound, dials again and stops
// on cancel, at every stage of the control connection.
func TestPartialFrameAfterRefusalOnConnect(t *testing.T) {
	for name, stage := range map[string]func(context.Context, *websocket.Conn) error{
		"challenge": func(ctx context.Context, c *websocket.Conn) error {
			return c.Write(ctx, websocket.MessageText, []byte(`{"type":"nope"}`))
		},
		"ready": func(ctx context.Context, c *websocket.Conn) error {
			if _, f, err := challenge(ctx, c); err != nil || f.Type != "hello" {
				return errors.New("no hello")
			}
			return c.Write(ctx, websocket.MessageText, []byte(`{"type":"nope"}`))
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := startHub(t)
			attempts := make(chan error, 8)
			h.connectHook = func(c *websocket.Conn, raw net.Conn, r *http.Request) {
				ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
				defer cancel()
				err := stage(ctx, c)
				if err == nil {
					_, err = raw.Write(partialHeader)
				}
				attempts <- err
			}
			r := runAgent(t, h, nil)
			for _, what := range []string{"first attempt", "attempt after the stalled close"} {
				if err := waitFor(t, attempts, what); err != nil {
					t.Fatal(err)
				}
			}
			stopWithin(t, r, 3*time.Second)
		})
	}
}

func TestPartialFrameAfterRefusalOnControl(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	waitFor(t, h.hellos, "first hello")
	sendRaw(t, hc, websocket.MessageText, []byte(`{"type":"nope"}`))
	writeRaw(t, hc.raw, partialHeader)
	waitFor(t, h.hellos, "hello after the stalled close")
	dropped(t, hc.raw, 5*time.Second)
	stopWithin(t, r, 3*time.Second)
}

// F1, stream side: a stalled close on a stream's handshake still answers the
// attach (unavailable) and leaves the control connection and stop working.
func TestPartialFrameAfterRefusalOnStreamChallenge(t *testing.T) {
	h := startHub(t)
	raws := make(chan net.Conn, 1)
	h.streamHook = func(c *websocket.Conn, raw net.Conn, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if c.Write(ctx, websocket.MessageText, []byte(`{"type":"nope"}`)) == nil {
			raw.Write(partialHeader)
		}
		raws <- raw
	}
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "s1", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: streamID}))
	if res := receive(t, hc); res.ID != "s1" || res.Error != "unavailable" {
		t.Fatalf("attach over a stalled stream: %+v", res)
	}
	dropped(t, waitFor(t, raws, "stream"), 5*time.Second)
	stopWithin(t, r, 3*time.Second)
}

// F2: a frame over the stream's read limit, whose rest never comes, drops the
// transport at once instead of leaving it to a close that never ends.
func TestOversizedStreamFrameDropsTransport(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	header := make([]byte, 10)
	header[0], header[1] = 0x82, 0x7f
	binary.BigEndian.PutUint64(header[2:], 1<<20)
	go hs.raw.Write(append(header, make([]byte, maxInput+1)...))
	// Sooner than closeWindow: the transport is dropped, not left to a close.
	dropped(t, hs.raw, closeWindow*3/4)
	stopWithin(t, r, 3*time.Second)
}

// F2: a refused control frame followed by a stalled frame header: the close
// gets closeWindow, then the transport is dropped.
func TestRefusedStreamFrameThenPartialDropsTransport(t *testing.T) {
	h := startHub(t)
	r, _, hs := attached(t, h, nil)
	streamWrite(t, hs, websocket.MessageText, []byte(`{"type":"resize","rows":0,"cols":80}`))
	writeRaw(t, hs.raw, partialHeader)
	dropped(t, hs.raw, 5*time.Second)
	stopWithin(t, r, 3*time.Second)
}

// F3: one connection serves at most maxHandlers requests at once; the next is
// answered limit straight away, and the held ones still answer.
func TestRequestHandlersCapped(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	gate := make(chan struct{})
	var release sync.Once
	open := func() { release.Do(func() { close(gate) }) }
	t.Cleanup(open) // a failure must not leave handlers held past the test
	r.tmux.mu.Lock()
	r.tmux.gate = gate
	r.tmux.mu.Unlock()
	for i := range maxHandlers {
		send(t, hc, agentproto.Frame{Type: "list", ID: "held-" + string(rune('a'+i))})
	}
	send(t, hc, agentproto.Frame{Type: "list", ID: "over"})
	if got := receive(t, hc); got.Type != "result" || got.ID != "over" || got.Error != "limit" {
		t.Fatalf("request over the cap: %+v", got)
	}
	r.tmux.mu.Lock()
	r.tmux.gate = nil
	r.tmux.mu.Unlock()
	open()
	seen := map[string]bool{}
	for range maxHandlers {
		got := receive(t, hc)
		if got.Type != "result" || got.Error != "" || seen[got.ID] {
			t.Fatalf("held request: %+v", got)
		}
		seen[got.ID] = true
	}
	send(t, hc, agentproto.Frame{Type: "list", ID: "after"})
	if got := receive(t, hc); got.ID != "after" || got.Error != "" {
		t.Fatalf("after the held requests: %+v", got)
	}
}

// F3: an attach that fails gives its stream slot back.
func TestFailedAttachesFreeTheirSlots(t *testing.T) {
	h := startHub(t)
	h.refuseStreams.Store(true)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	for i := range maxStreams + 2 {
		send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "f" + string(rune('a'+i)), Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
		if res := receive(t, hc); res.Error != "unavailable" {
			t.Fatalf("failed attach %d: %+v", i, res)
		}
	}
	h.refuseStreams.Store(false)
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "ok", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
	waitFor(t, h.streams, "stream")
	if res := receive(t, hc); res.ID != "ok" || res.Error != "" {
		t.Fatalf("attach after failures: %+v", res)
	}
}

func newStreamID(t *testing.T) string {
	t.Helper()
	b := make([]byte, 16)
	rand.Read(b)
	return b64(b)
}

func streamDials(h *fakeHub) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, r := range h.requests {
		if r.URL.Path == "/agent/stream" {
			n++
		}
	}
	return n
}

// F3: the agent holds at most maxStreams streams, across control
// connections; one over the cap is answered limit without dialling, and a
// stream that ends frees its place.
func TestStreamsCapped(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	r.tmux.mu.Lock()
	r.tmux.sessions["lab-term-1"] = false
	r.tmux.mu.Unlock()
	hc := waitFor(t, h.controls, "control connection")
	var open []*hubStream
	for i := range maxStreams {
		send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "a" + string(rune('a'+i)), Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
		open = append(open, waitFor(t, h.streams, "stream"))
		if res := receive(t, hc); res.Error != "" {
			t.Fatalf("attach %d: %+v", i, res)
		}
	}
	dials := streamDials(h)
	send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: "over", Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
	if res := receive(t, hc); res.ID != "over" || res.Error != "limit" {
		t.Fatalf("stream over the cap: %+v", res)
	}
	if streamDials(h) != dials {
		t.Fatal("dialled a stream over the cap")
	}
	open[0].c.Close(websocket.StatusNormalClosure, "")
	deadline := time.Now().Add(5 * time.Second)
	for i := 0; ; i++ {
		id := "again-" + string(rune('a'+i%26))
		send(t, hc, signed(t, h.origin, agentproto.Frame{Type: "attach", ID: id, Name: "lab-term-1", Session: "$1", ShellID: "id-of-lab-term-1", Server: "4242", Stream: newStreamID(t)}))
		if res := receive(t, hc); res.Error == "" {
			waitFor(t, h.streams, "stream in the freed place")
			break
		} else if res.Error != "limit" || time.Now().After(deadline) {
			t.Fatalf("after a stream ended: %+v", res)
		}
		time.Sleep(20 * time.Millisecond)
	}
	stopWithin(t, r, 3*time.Second)
}
