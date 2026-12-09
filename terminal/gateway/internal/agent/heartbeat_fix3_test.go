package agent

import (
	"context"
	"net"
	"net/http"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Review 181 F9: the agent's own control heartbeat follows the hub's rule. A
// link that delivered data since the heartbeat last looked (a frame read from
// the hub, or a result written to it that completed) is alive and is not
// pinged; only a link with no progress for a whole interval is pinged, and
// any failed ping drops it, not only a late pong. These run on real loopback
// connections.

// The hub sends frames all the time but answers no ping: its frames keep the
// link, and no ping goes out.
func TestFix3HubSendingFramesKeepsTheLink(t *testing.T) {
	h, peers := h5tPeerHub(t)
	r := runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout = 50*time.Millisecond, 100*time.Millisecond })
	p := waitFor(t, peers, "raw peer")
	frame := agentproto.Encode(agentproto.Frame{Type: "result", ID: "unasked"}) // not a request: ignored
	send := func(d time.Duration) {
		for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
			if err := h5tWriteFrame(p.raw, 1, frame); err != nil {
				t.Fatal("the link was dropped:", err)
			}
		}
	}
	send(200 * time.Millisecond) // any ping out before now is answered
	p.mu.Lock()
	p.pong = false
	p.mu.Unlock()
	before := p.pings.Load()
	send(time.Second)
	if h5tLogged(r, "did not answer a ping") {
		t.Fatal("a hub that sends frames was dropped")
	}
	if n := p.pings.Load() - before; n != 0 {
		t.Fatal(n, "pings went out while the hub sent frames")
	}
}

func fix3Buffers(size int) func(string, string, syscall.RawConn) error {
	return func(_, _ string, c syscall.RawConn) error {
		var err error
		if cerr := c.Control(func(fd uintptr) {
			if err = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF, size); err == nil {
				err = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, size)
			}
		}); cerr != nil {
			return cerr
		}
		return err
	}
}

// The hub floods requests and reads nothing back, so the agent's result
// writes stall and hold the socket: the agent's ping then fails on the
// library's own 5 s control-write timeout, well before PingTimeout. That
// failed ping drops the link at once; it does not wait for the 10 s write
// timeout to end it.
//
// FT2: the hub's socket buffers are fixed before the connection opens. Set
// after it (as SetReadBuffer once did here), they left the system's
// autotuning on, and the hub's receive buffer kept growing as long as the
// agent's results trickled in: about 1.7 MB in 0.5 s at full speed, but some
// 31 MB over 35 s under the race detector, past this test's 20 s wait. The
// drop itself came 5.5 s after the stall either way.
func TestFix3EarlyPingFailureDropsTheLink(t *testing.T) {
	h := startHubWith(t, hubOpts{buffers: 16 << 10})
	var first atomic.Bool
	// stalled is the hub's last write that went through: the agent has read
	// nothing since.
	type outcome struct {
		stalled time.Time
		dropped time.Time
	}
	result := make(chan outcome, 1)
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
		go func() {
			list := agentproto.Encode(agentproto.Frame{Type: "list", ID: "flood"})
			var o outcome
			for h5tWriteFrame(raw, 1, list) == nil {
				o.stalled = time.Now()
			}
			o.dropped = time.Now()
			result <- o
		}()
	}
	r := runAgent(t, h, func(c *Config) {
		c.PingInterval, c.PingTimeout = 500*time.Millisecond, 10*time.Second
		client := *c.Client
		transport := client.Transport.(*http.Transport).Clone()
		transport.DialContext = (&net.Dialer{Control: fix3Buffers(16 << 10)}).DialContext
		client.Transport = transport
		c.Client = &client
	})
	o := waitForWithin(t, result, "the link to drop", 20*time.Second)
	// One interval, then the 5 s control-write timeout: well before the 10 s
	// write timeout would end it.
	d := o.dropped.Sub(o.stalled)
	if d > 8*time.Second {
		t.Fatalf("the link was dropped only %v after the agent stalled", d)
	}
	t.Logf("dropped %v after the agent stalled", d)
	if !h5tLogged(r, "did not answer a ping") {
		t.Fatal("the heartbeat did not drop the link")
	}
}

func waitForWithin[T any](t *testing.T, ch <-chan T, what string, within time.Duration) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(within):
		t.Fatal("timed out waiting for", what)
	}
	var zero T
	return zero
}
