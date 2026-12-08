package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agent"
	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// miniHub answers enrollment (any key, code 12345678) and the connect
// handshake for the key it enrolled. It records each code it was sent.
type miniHub struct {
	server *httptest.Server
	mu     sync.Mutex
	codes  []string
	key    []byte
	hellos chan agentproto.Frame
	done   chan struct{}
}

func startMiniHub(t *testing.T) *miniHub {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener; the lead must run the command tests")
	}
	if err != nil {
		t.Fatal(err)
	}
	h := &miniHub{hellos: make(chan agentproto.Frame, 4), done: make(chan struct{})}
	enc := base64.RawURLEncoding
	mux := http.NewServeMux()
	mux.HandleFunc("POST /agent/enroll", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Code, Machine, PublicKey string }
		json.NewDecoder(r.Body).Decode(&body)
		h.mu.Lock()
		h.codes = append(h.codes, body.Code)
		h.key, _ = enc.DecodeString(body.PublicKey)
		h.mu.Unlock()
		if body.Code != "12345678" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"challenge": enc.EncodeToString(make([]byte, 32))})
	})
	mux.HandleFunc("POST /agent/enroll/finish", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /agent/connect", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ch := make([]byte, 32)
		rand.Read(ch)
		c.Write(r.Context(), websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "challenge", Challenge: enc.EncodeToString(ch)}))
		_, b, err := c.Read(r.Context())
		if err != nil {
			return
		}
		f, _ := agentproto.Decode(b)
		h.mu.Lock()
		pub, _ := agentproto.PublicKey(h.key)
		h.mu.Unlock()
		msg, _ := agentproto.Message(agentproto.Connect, h.server.URL, "alpha", ch, "")
		sig, _ := enc.DecodeString(f.Signature)
		if pub == nil || !agentproto.Verify(pub, msg, sig) {
			c.Close(websocket.StatusPolicyViolation, "")
			return
		}
		c.Write(r.Context(), websocket.MessageText, agentproto.Encode(agentproto.Frame{Type: "ready"}))
		h.hellos <- f
		for {
			if _, _, err := c.Read(r.Context()); err != nil {
				return
			}
		}
	})
	h.server = &httptest.Server{Listener: l, Config: &http.Server{Handler: mux}}
	h.server.StartTLS()
	t.Cleanup(h.server.Close)
	old := httpClient
	httpClient = h.server.Client
	t.Cleanup(func() { httpClient = old })
	return h
}

func TestParseFlags(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	o, err := parse([]string{"--hub", "https://hub.invalid:8443", "--machine", "alpha"})
	if err != nil || o.hub != "https://hub.invalid:8443" || o.machine != "alpha" || o.stateDir != filepath.Join(home, ".local", "state", "labterm-agent") {
		t.Fatalf("%+v %v", o, err)
	}
	o, err = parse([]string{"--hub", "https://hub.invalid:8443", "--machine", "alpha", "--state-dir", "/x/y/../state/"})
	if err != nil || o.stateDir != "/x/state" {
		t.Fatalf("%+v %v", o, err)
	}
	for _, bad := range [][]string{
		{"--machine", "alpha"},
		{"--hub", "https://hub.invalid:8443"},
		{"--hub", "http://hub.invalid:8443", "--machine", "alpha"},
		{"--hub", "https://hub.invalid:8443/x", "--machine", "alpha"},
		{"--hub", "https://hub.invalid:8443", "--machine", "al/pha"},
		{"--hub", "https://hub.invalid:8443", "--machine", "alpha", "--state-dir", "relative"},
		{"--hub", "https://hub.invalid:8443", "--machine", "alpha", "12345678"},
		{"--hub", "https://hub.invalid:8443", "--machine", "alpha", "--code", "12345678"},
	} {
		if _, err := parse(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestUsage(t *testing.T) {
	for _, args := range [][]string{nil, {"serve"}, {"enroll", "--hub"}} {
		var out, errOut bytes.Buffer
		if code := run(context.Background(), args, strings.NewReader(""), &out, &errOut); code != 2 || out.Len() != 0 {
			t.Fatalf("%q: exit %d, stdout %q", args, code, out.String())
		}
	}
}

// The one-time code comes from stdin only: never argv, never echoed.
func TestEnrollReadsCodeFromStdin(t *testing.T) {
	h := startMiniHub(t)
	dir := filepath.Join(t.TempDir(), "state")
	args := []string{"enroll", "--hub", h.server.URL, "--machine", "alpha", "--state-dir", dir}

	var out, errOut bytes.Buffer
	if code := run(context.Background(), append(args, "12345678"), strings.NewReader(""), &out, &errOut); code != 2 {
		t.Fatal("code in argv accepted", code)
	}
	if code := run(context.Background(), append(args, "--code", "12345678"), strings.NewReader(""), &out, &errOut); code != 2 {
		t.Fatal("--code accepted", code)
	}
	h.mu.Lock()
	n := len(h.codes)
	h.mu.Unlock()
	if n != 0 {
		t.Fatal("argv code reached the hub")
	}

	out.Reset()
	errOut.Reset()
	if code := run(context.Background(), args, strings.NewReader("12345678\n"), &out, &errOut); code != 0 || out.String() != "enrolled\n" || errOut.Len() != 0 {
		t.Fatalf("exit %d stdout %q stderr %q", code, out.String(), errOut.String())
	}
	h.mu.Lock()
	codes := append([]string(nil), h.codes...)
	h.mu.Unlock()
	if len(codes) != 1 || codes[0] != "12345678" {
		t.Fatal("hub got", codes)
	}
	if info, err := os.Lstat(filepath.Join(dir, "agent.key")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal("key file", err)
	}

	out.Reset()
	errOut.Reset()
	if code := run(context.Background(), args, strings.NewReader("87654321\n"), &out, &errOut); code != 1 || out.Len() != 0 ||
		!strings.HasPrefix(errOut.String(), "labterm-agent: ") || strings.Contains(errOut.String(), "87654321") {
		t.Fatalf("refused: exit %d stdout %q stderr %q", code, out.String(), errOut.String())
	}
	for _, empty := range []string{"", "\n", "  \n"} {
		if code := run(context.Background(), args, strings.NewReader(empty), &out, &errOut); code != 1 {
			t.Fatalf("empty code %q: exit %d", empty, code)
		}
	}
}

func TestReadCode(t *testing.T) {
	for in, want := range map[string]string{"12345678\n": "12345678", "12345678\r\n": "12345678", " 12345678 \n": "12345678", "12345678": "12345678"} {
		if got, err := readCode(strings.NewReader(in)); err != nil || got != want {
			t.Fatalf("%q: %q %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "\n", strings.Repeat("1", 200) + "\n"} {
		if _, err := readCode(strings.NewReader(bad)); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestRunNeedsEnrollment(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	var out, errOut bytes.Buffer
	code := run(context.Background(), []string{"run", "--hub", "https://hub.invalid:8443", "--machine", "alpha", "--state-dir", dir}, strings.NewReader(""), &out, &errOut)
	if code != 1 || !strings.Contains(errOut.String(), "enroll") {
		t.Fatalf("exit %d stderr %q", code, errOut.String())
	}
	if _, err := os.Lstat(filepath.Join(dir, "agent.key")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("run made a key")
	}
}

// run connects with the enrolled key and returns 0 when stopped (the signal
// context is the caller's; cancelling it is what SIGTERM or SIGINT does).
func TestRunConnectsAndStops(t *testing.T) {
	h := startMiniHub(t)
	dir := filepath.Join(t.TempDir(), "state")
	key, err := agent.LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.key = agentproto.MarshalPublic(&key.PublicKey)
	h.mu.Unlock()
	// Never the real tmux: this hub sends no requests, and the path is fake.
	oldLook := lookTmux
	lookTmux = func(string) (string, error) { return "/fake/tmux", nil }
	t.Cleanup(func() { lookTmux = oldLook })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int, 1)
	var out, errOut bytes.Buffer
	go func() {
		done <- run(ctx, []string{"run", "--hub", h.server.URL, "--machine", "alpha", "--state-dir", dir}, strings.NewReader(""), &out, &errOut)
	}()
	select {
	case f := <-h.hellos:
		if f.Machine != "alpha" {
			t.Fatal(f)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no verified hello")
	}
	cancel()
	select {
	case code := <-done:
		if code != 0 || out.Len() != 0 {
			t.Fatalf("exit %d stdout %q", code, out.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("run did not stop")
	}
}
