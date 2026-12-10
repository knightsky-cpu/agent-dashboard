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

// PBb item 1 (review 231 F1): Refuse answers a /ws the hub will not bridge
// with an upgraded socket closed at once with a code and reason the page can
// read. It admits exactly what Handler admits, with the same accept options.

func refuseServer(t *testing.T) (*Bridge, *testGate, string) {
	t.Helper()
	gate := &testGate{}
	gate.valid.Store(true)
	var bridge *Bridge
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridge.Refuse("session-a", 4403, "owner_unverified").ServeHTTP(w, r)
	}))
	var err error
	bridge, err = New(server.URL, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := bridge.Shutdown(ctx); err != nil {
			t.Errorf("shutdown: %v", err)
		}
		server.Close()
	})
	return bridge, gate, server.URL
}

func TestPBbRefuseClosesWithCodeAndReason(t *testing.T) {
	_, _, origin := refuseServer(t)
	c := dial(t, origin)
	// The first read is the close: nothing else is sent.
	kind, data, err := c.Read(testContext(t))
	var closed websocket.CloseError
	if !errors.As(err, &closed) || closed.Code != 4403 || closed.Reason != "owner_unverified" {
		t.Fatalf("read %v %q, err %v; want close 4403 owner_unverified", kind, data, err)
	}
}

// A peer that never answers the close does not hold the request past the
// close window.
func TestPBbRefuseDoesNotWaitForThePeer(t *testing.T) {
	bridge, _, origin := refuseServer(t)
	c, _, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {origin}}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	// Not reading: the close frame is never answered. Shutdown waits for
	// the refusal's request, which must end within the close window.
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	time.Sleep(10 * time.Millisecond)
	if err := bridge.Shutdown(ctx); err != nil {
		t.Fatal("the refusal outlived its close window:", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("shutdown took %v", d)
	}
}

func TestPBbRefuseKeepsHandlersChecks(t *testing.T) {
	t.Run("origin", func(t *testing.T) {
		for _, bad := range []string{"", "http://other.example:8888", "same-host-wrong-scheme", "duplicate"} {
			_, _, origin := refuseServer(t)
			header := http.Header{}
			switch bad {
			case "":
			case "same-host-wrong-scheme":
				header["Origin"] = []string{strings.Replace(origin, "http:", "https:", 1)}
			case "duplicate":
				header["Origin"] = []string{origin, origin}
			default:
				header["Origin"] = []string{bad}
			}
			c, response, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: header})
			if c != nil {
				c.CloseNow()
			}
			if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
				t.Fatalf("origin %q was upgraded", bad)
			}
		}
	})
	t.Run("session", func(t *testing.T) {
		_, gate, origin := refuseServer(t)
		gate.valid.Store(false)
		c, response, err := websocket.Dial(testContext(t), "ws"+strings.TrimPrefix(origin, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {origin}}})
		if c != nil {
			c.CloseNow()
		}
		if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
			t.Fatal("an ended session was upgraded")
		}
		gate.valid.Store(true)
		bridge, _ := New("https://terminal.example", gate)
		w := httptest.NewRecorder()
		bridge.Refuse("", 4403, "owner_unverified").ServeHTTP(w, admissionRequest())
		if w.Code != http.StatusForbidden {
			t.Fatalf("no session: %d", w.Code)
		}
	})
	t.Run("shutdown", func(t *testing.T) {
		gate := &testGate{}
		gate.valid.Store(true)
		bridge, _ := New("https://terminal.example", gate)
		if err := bridge.Shutdown(context.Background()); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		bridge.Refuse("session-a", 4403, "owner_unverified").ServeHTTP(w, admissionRequest())
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("after shutdown: %d", w.Code)
		}
	})
	t.Run("not a websocket", func(t *testing.T) {
		gate := &testGate{}
		gate.valid.Store(true)
		bridge, _ := New("https://terminal.example", gate)
		w := httptest.NewRecorder()
		bridge.Refuse("session-a", 4403, "owner_unverified").ServeHTTP(w, admissionRequest())
		if w.Code != http.StatusUpgradeRequired {
			t.Fatalf("a plain request: %d", w.Code)
		}
	})
}
