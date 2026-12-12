package wsterm

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// HZ PB-T4 and PB-F4 (M05): a client that offers permessage-deflate gets an
// upgrade with no compression extension, on both the bridge and a refusal.
func TestHZUpgradeRefusesPermessageDeflate(t *testing.T) {
	offer := func(t *testing.T, origin string) *http.Response {
		t.Helper()
		c, response, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{
			HTTPHeader:      http.Header{"Origin": []string{origin}},
			CompressionMode: websocket.CompressionContextTakeover,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.CloseNow() })
		return response
	}
	t.Run("refusal", func(t *testing.T) {
		_, _, origin := refuseServer(t)
		response := offer(t, origin)
		if got := response.Header.Get("Sec-WebSocket-Extensions"); got != "" {
			t.Fatalf("the refusal agreed to an extension: %q", got)
		}
	})
	t.Run("bridge", func(t *testing.T) {
		_, _, origin := setup(t, newTerminal(t))
		response := offer(t, origin)
		if got := response.Header.Get("Sec-WebSocket-Extensions"); got != "" {
			t.Fatalf("the bridge agreed to an extension: %q", got)
		}
	})
	t.Run("the offer is real", func(t *testing.T) {
		// Prove the dial does offer it: a server that allows compression
		// answers with the extension, so the checks above are not vacuous.
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: websocket.CompressionContextTakeover})
			if err == nil {
				c.CloseNow()
			}
		}))
		defer server.Close()
		response := offer(t, server.URL)
		if !strings.Contains(response.Header.Get("Sec-WebSocket-Extensions"), "permessage-deflate") {
			t.Fatal("the dial did not offer permessage-deflate")
		}
	})
}

// HZ PB-T5 and PB-F5 (M37): the Origin must match byte for byte. A different
// letter case, or the right host on another port, is refused with 403 on the
// bridge and on a refusal; the library alone would admit a request whose
// Origin host equals the request host in any case.
func TestHZOriginIsMatchedExactly(t *testing.T) {
	variants := func(origin string) map[string]string {
		return map[string]string{
			"upper-case scheme": strings.Replace(origin, "http:", "HTTP:", 1),
			"another host":      strings.Replace(origin, "127.0.0.1", "LOCALHOST", 1),
			"wrong port":        "http://127.0.0.1:1",
			"trailing slash":    origin + "/",
		}
	}
	dialWith := func(t *testing.T, origin, header string) (*websocket.Conn, *http.Response, error) {
		return websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{header}}})
	}
	for _, kind := range []string{"bridge", "refusal"} {
		for name := range variants("http://127.0.0.1:1") {
			name := name
			t.Run(kind+" "+name, func(t *testing.T) {
				var origin string
				if kind == "bridge" {
					_, _, origin = setup(t, newTerminal(t))
				} else {
					_, _, origin = refuseServer(t)
				}
				c, response, err := dialWith(t, origin, variants(origin)[name])
				if c != nil {
					c.CloseNow()
				}
				if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
					t.Fatalf("origin %q was admitted", variants(origin)[name])
				}
			})
		}
	}
	// Unit form with a host that has letters, no listener needed.
	for _, kind := range []string{"bridge", "refusal"} {
		gate := &testGate{}
		gate.valid.Store(true)
		bridge, err := New("https://terminal.example", gate)
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{"https://TERMINAL.example", "HTTPS://terminal.example", "https://terminal.example:443"} {
			r := admissionRequest()
			r.Header.Set("Origin", bad)
			w := httptest.NewRecorder()
			if kind == "bridge" {
				bridge.Handler("session-a", newTerminal(t)).ServeHTTP(w, r)
			} else {
				bridge.Refuse("session-a", 4403, "owner_unverified").ServeHTTP(w, r)
			}
			if w.Code != http.StatusForbidden {
				t.Errorf("%s: origin %q gave %d, want 403", kind, bad, w.Code)
			}
		}
	}
}

// HZ PB-F3 (M04b): Shutdown waits for a refusal still in flight. A peer that
// never answers the close holds the refusal for its close window, so a short
// Shutdown deadline expires; a longer one then succeeds.
func TestHZShutdownWaitsForAnInFlightRefusal(t *testing.T) {
	bridge, _, origin := refuseServer(t)
	c, _, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {origin}}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	short, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := bridge.Shutdown(short); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown returned %v while a refusal was in flight, want its deadline", err)
	}
	long, cancelLong := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelLong()
	if err := bridge.Shutdown(long); err != nil {
		t.Fatal("the refusal outlived its close window:", err)
	}
}
