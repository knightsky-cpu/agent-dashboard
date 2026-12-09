package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/liveness"

	"github.com/coder/websocket"
)

// Review 178 F1, the control link: a ping that fails before the heartbeat's
// own deadline (the library's 5 s control-write timeout while a request's
// write holds the socket) drops the link as a disconnect would, and beat
// never leaves a live link unwatched.
func TestFix2EarlyPingFailureDropsTheLink(t *testing.T) {
	for _, c := range []struct {
		name string
		ping func(context.Context) error
	}{
		{"control write timeout", func(context.Context) error {
			return fmt.Errorf("failed to ping: failed to write control frame opPing: %w", context.DeadlineExceeded)
		}},
		{"any other error", func(context.Context) error { return errors.New("broken pipe") }},
	} {
		t.Run(c.name, func(t *testing.T) {
			live := make(chan struct{})
			dropped := make(chan struct{}, 1)
			returned := make(chan struct{})
			go func() {
				defer close(returned)
				beat(context.Background(), live, 10*time.Millisecond, 10*time.Second, liveness.Allowance, &liveness.Progress{}, c.ping, func() { dropped <- struct{}{} })
			}()
			select {
			case <-dropped:
			case <-time.After(2 * time.Second):
				close(live)
				t.Fatal("a failed ping left the link up")
			}
			select {
			case <-returned:
			case <-time.After(time.Second):
				t.Fatal("beat did not return after the drop")
			}
		})
	}
}

// Answered pings keep the link.
func TestFix2AnsweredPingsKeepTheLink(t *testing.T) {
	live := make(chan struct{})
	defer close(live)
	pings := make(chan struct{}, 64)
	dropped := make(chan struct{}, 1)
	go beat(context.Background(), live, 5*time.Millisecond, time.Second, liveness.Allowance, &liveness.Progress{}, func(context.Context) error {
		select {
		case pings <- struct{}{}:
		default:
		}
		return nil
	}, func() { dropped <- struct{}{} })
	for i := 0; i < 5; i++ {
		select {
		case <-pings:
		case <-dropped:
			t.Fatal("answered pings dropped the link")
		case <-time.After(2 * time.Second):
			t.Fatal("beat stopped pinging")
		}
	}
}

// Review 178 F3: a refused signature on /agent/stream is written as
// agent_refused, within the source's budget, as on /agent/connect.
func TestFix2RefusedStreamSignatureIsAudited(t *testing.T) {
	out := &lockedLog{}
	f := setupLogged(t, out)
	server := listen(t, f)
	f.enrollAgent(t, "beta", newAgentKey(t))
	stranger := newAgentKey(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	hostile := http.Header{"X-Forwarded-For": {"203.0.113.9"}}
	for i := 0; i < 30; i++ {
		c, status := h5tDialStatus(ctx, server, "/agent/stream", hostile)
		if status != 101 {
			t.Fatal(i, status)
		}
		ch := readChallenge(t, ctx, c)
		frame := agentproto.Frame{Type: "stream", Machine: "beta", Stream: "stream-aaaaaaaaaaaa", Signature: encode(agentSign(t, stranger, agentproto.Stream, "beta", ch, "stream-aaaaaaaaaaaa"))}
		if err := c.Write(ctx, websocket.MessageText, agentproto.Encode(frame)); err != nil {
			t.Fatal(err)
		}
		_, _, err := c.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatal("not refused", err)
		}
		c.CloseNow()
		if i == 0 {
			waitFor(t, "a refused stream signature left no trace", func() bool { return out.count("agent_refused") == 1 })
		}
	}
	waitFor(t, "the refusals were not limited", func() bool { return out.count("audit_suppressed") == 1 })
	if n := out.count("agent_refused"); n != 20 {
		t.Fatal("one peer wrote", n, "refused-agent lines")
	}
	if !strings.Contains(out.String(), `"route":"/agent/stream"`) {
		t.Fatal("the refusal does not name its route", out.String())
	}
}
