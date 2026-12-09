package api

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/term"
	"agentdashboard/terminal/gateway/internal/wsterm"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F7: the page's acks are flow control, not client
// input, so they never extend the session's idle deadline; input does.
func TestFT2cAcksDoNotExtendTheSessionIdleTimeout(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener")
	}
	if err != nil {
		t.Fatal(err)
	}
	f := setup(t)
	f.api.config.Start = func(ctx context.Context, _ []string, o term.Options) (wsterm.Terminal, error) {
		return term.Start(ctx, []string{"/bin/sh", "-c", "stty raw -echo -opost; printf ready; cat"}, o)
	}
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: f.api}}
	server.Start()
	defer server.Close()
	f.server = server
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		r.Host = "alpha.invalid"
		return http.DefaultTransport.RoundTrip(r)
	})
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws?ticket="+ticket+"&shell=lab-term-1", &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: http.Header{"Origin": {origin}, "Cookie": {f.cookie.Name + "=" + f.cookie.Value}}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	if _, ready, err := c.Read(ctx); err != nil || string(ready) != "ready" {
		t.Fatal("ready", err)
	}
	frames := make(chan []byte, 16)
	go func() {
		for {
			_, b, err := c.Read(ctx)
			if err != nil {
				return
			}
			frames <- b
		}
	}()
	lastUsed := func() time.Time {
		item, ok := f.table.Get(f.cookie.Value)
		if !ok {
			t.Fatal("the session ended")
		}
		return item.LastUsed
	}
	f.advance(time.Minute)
	before := lastUsed()
	// Acks, each one seen by the server before the pong that follows it.
	for _, ack := range []string{`{"type":"ack","bytes":5}`, `{"type":"ack","bytes":5}`} {
		if err := c.Write(ctx, websocket.MessageText, []byte(ack)); err != nil {
			t.Fatal(err)
		}
		if err := c.Ping(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if after := lastUsed(); !after.Equal(before) {
		t.Fatalf("an ack moved the idle deadline: last used %v, was %v", after, before)
	}
	// Input does extend it: the check sees a touch.
	if err := c.Write(ctx, websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-frames:
	case <-ctx.Done():
		t.Fatal("no echo")
	}
	if after := lastUsed(); !after.Equal(f.clock()) {
		t.Fatalf("input did not touch the session: last used %v, now %v", after, f.clock())
	}
}
