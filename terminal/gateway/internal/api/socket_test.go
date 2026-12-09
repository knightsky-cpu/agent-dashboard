package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/wsterm"
	"github.com/coder/websocket"
)

func TestFirstResizeStartsPTY(t *testing.T) {
	var calls atomic.Int32
	var got term.Options
	terminal := newEcho()
	l := newLazy(context.Background(), []string{"/fake/tmux", "attach-session", "-t", "=lab-term-1"}, func(_ context.Context, _ []string, o term.Options) (wsterm.Terminal, error) {
		calls.Add(1)
		got = o
		return terminal, nil
	})
	if calls.Load() != 0 {
		t.Fatal("PTY started before resize")
	}
	if _, err := l.Write([]byte("early")); err == nil {
		t.Fatal("input accepted before first resize")
	}
	if err := l.Resize(37, 121); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 || got.Rows != 37 || got.Cols != 121 {
		t.Fatal("first dimensions", got)
	}
	if err := l.Resize(40, 100); err != nil || calls.Load() != 1 {
		t.Fatal("resize restarted PTY", err)
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if err := l.Resize(24, 80); err == nil {
		t.Fatal("closed terminal restarted")
	}
	l = newLazy(context.Background(), nil, func(context.Context, []string, term.Options) (wsterm.Terminal, error) {
		t.Fatal("closed lazy terminal started")
		return nil, nil
	})
	done := make(chan error, 1)
	go func() { _, e := l.Read(make([]byte, 1)); done <- e }()
	l.Close()
	select {
	case err := <-done:
		if !errors.Is(err, io.EOF) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("close did not unblock read")
	}
}
func TestLoopbackEnrollmentWebsocketEcho(t *testing.T) {
	for _, end := range []string{"kill", "revoke", "shutdown"} {
		t.Run(end, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
				t.Skip("sandbox denies loopback listener; lead must run enrollment/WebSocket echo and closure flow")
			}
			if err != nil {
				t.Fatal(err)
			}
			f := setup(t)
			f.api.config.Start = func(ctx context.Context, args []string, o term.Options) (wsterm.Terminal, error) {
				if len(args) != 4 || args[0] != "/fake/tmux" || args[1] != "attach-session" || args[3] != "$1" { // FT2b: by tmux's own session id
					t.Error("attach argv", args)
				}
				return term.Start(ctx, []string{"/bin/sh", "-c", "stty raw -echo -opost; printf ready; cat"}, o)
			}
			server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
			server.Start()
			defer server.Close()
			f.server = server
			id := f.enroll(t)
			f.step(t, 1)
			f.request(t, "POST", "/api/shells", map[string]any{}, 201)
			ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			// Override Host while retaining the loopback transport and exact HTTPS Origin.
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				r.Host = "alpha.invalid"
				return http.DefaultTransport.RoundTrip(r)
			})
			c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws?ticket="+ticket+"&shell=lab-term-1", &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":37,"cols":121}`)); err != nil {
				t.Fatal(err)
			}
			kind, ready, err := c.Read(ctx)
			if err != nil || kind != websocket.MessageBinary || string(ready) != "ready" {
				t.Fatal("fake command ready", err)
			}
			data := []byte{0, 13, 10, 0xf0, 0x9f, 0x98, 0x80, 255}
			if err := c.Write(ctx, websocket.MessageBinary, data); err != nil {
				t.Fatal(err)
			}
			var got []byte
			for len(got) < len(data) {
				kind, part, e := c.Read(ctx)
				if e != nil || kind != websocket.MessageBinary {
					t.Fatal("echo", e)
				}
				got = append(got, part...)
			}
			if !bytes.Equal(got, data) {
				t.Fatal("echo changed bytes")
			}
			code := websocket.StatusPolicyViolation
			switch end {
			case "kill":
				f.devices.Kill()
			case "revoke":
				f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": id}, 204)
			case "shutdown":
				code = websocket.StatusGoingAway
				go f.api.Close(ctx)
			}
			_, _, err = c.Read(ctx)
			if websocket.CloseStatus(err) != code {
				t.Fatal("idle socket did not close", err)
			}
		})
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
