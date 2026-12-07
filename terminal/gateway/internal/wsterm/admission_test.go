package wsterm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

type ownedTerminal struct {
	*testTerminal
	closes atomic.Int32
}

func (t *ownedTerminal) Close() error {
	t.closes.Add(1)
	return t.testTerminal.Close()
}

func admissionRequest() *http.Request {
	r := httptest.NewRequest(http.MethodGet, "https://terminal.example/", nil)
	r.Header.Set("Origin", "https://terminal.example")
	return r
}

// Removing the pre-upgrade gate must change 403 to an attempted upgrade. The
// second request uses the very same handler, so it also catches a spent attach.
func TestPreUpgradeGateRetainsTerminalAndAttach(t *testing.T) {
	gate := &testGate{}
	bridge, err := New("https://terminal.example", gate)
	if err != nil {
		t.Fatal(err)
	}
	terminal := &ownedTerminal{testTerminal: newTerminal(t)}
	handler := bridge.Handler("session-a", terminal)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, admissionRequest())
	if w.Code != http.StatusForbidden || w.Header().Get("Upgrade") != "" {
		t.Fatalf("revoked admission: status=%d upgrade=%q", w.Code, w.Header().Get("Upgrade"))
	}
	if terminal.closes.Load() != 0 || len(terminal.inputBytes()) != 0 || len(terminal.sizes) != 0 {
		t.Fatal("rejected admission took terminal ownership or acted on it")
	}
	gate.valid.Store(true)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, admissionRequest())
	if w.Code != http.StatusUpgradeRequired {
		t.Fatalf("rejection consumed attach: retry status=%d", w.Code)
	}
	// The caller can still write its terminal after both rejected requests.
	if _, err := terminal.Write([]byte("caller")); err != nil || terminal.closes.Load() != 0 {
		t.Fatalf("caller lost terminal: %v", err)
	}
}

// Removing Accept's used.Store(false) makes the second failed upgrade a 409.
func TestFailedUpgradeReleasesAttach(t *testing.T) {
	gate := &testGate{}
	gate.valid.Store(true)
	bridge, err := New("https://terminal.example", gate)
	if err != nil {
		t.Fatal(err)
	}
	terminal := &ownedTerminal{testTerminal: newTerminal(t)}
	handler := bridge.Handler("session-a", terminal)
	for range 2 {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, admissionRequest())
		if w.Code != http.StatusUpgradeRequired || terminal.closes.Load() != 0 {
			t.Fatalf("failed upgrade consumed attach or terminal: status=%d closes=%d", w.Code, terminal.closes.Load())
		}
	}
}

func TestPreUpgradeShutdownReturnsUnavailable(t *testing.T) {
	gate := &testGate{}
	gate.valid.Store(true)
	bridge, err := New("https://terminal.example", gate)
	if err != nil {
		t.Fatal(err)
	}
	if err := bridge.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	terminal := &ownedTerminal{testTerminal: newTerminal(t)}
	w := httptest.NewRecorder()
	bridge.Handler("session-a", terminal).ServeHTTP(w, admissionRequest())
	if w.Code != http.StatusServiceUnavailable || terminal.closes.Load() != 0 {
		t.Fatalf("shutdown admission: status=%d closes=%d", w.Code, terminal.closes.Load())
	}
}

func TestControlMessageByteBound(t *testing.T) {
	control := `{"type":"resize","rows":24,"cols":80}`
	for _, size := range []int{1024, 1025} {
		data := []byte(control + strings.Repeat(" ", size-len(control)))
		rows, cols, err := resizeMessage(data)
		if size == 1024 {
			if err != nil || rows != 24 || cols != 80 {
				t.Fatalf("valid boundary control rejected: %v", err)
			}
		} else if err == nil {
			t.Fatal("control beyond 1024 bytes accepted")
		}
	}
}
