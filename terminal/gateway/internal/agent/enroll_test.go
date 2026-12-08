package agent

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseHub(t *testing.T) {
	for in, want := range map[string]string{
		"https://hub.invalid:8443": "https://hub.invalid:8443",
		"https://hub.invalid":      "https://hub.invalid",
		"https://127.0.0.1:9":      "https://127.0.0.1:9",
	} {
		if got, err := ParseHub(in); err != nil || got != want {
			t.Fatalf("ParseHub(%q) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "hub.invalid:8443", "http://hub.invalid:8443", "wss://hub.invalid", "https://", "https://hub.invalid:8443/",
		"https://hub.invalid:8443/agent", "https://user@hub.invalid", "https://hub.invalid?x=1", "https://hub.invalid#x", "https://hub.invalid:8443 ",
		"https://hub invalid", "https://hub.invalid:x", "HTTPS://hub.invalid", "https://hub.invalid:"} {
		if got, err := ParseHub(bad); err == nil {
			t.Fatalf("ParseHub(%q) accepted as %q", bad, got)
		}
	}
}

func TestNewChecksConfig(t *testing.T) {
	k := newKey(t)
	good := Config{Hub: "https://hub.invalid:8443", Machine: "alpha", Key: k}
	if _, err := New(good); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]Config{
		"hub":     {Hub: "http://hub.invalid", Machine: "alpha", Key: k},
		"machine": {Hub: good.Hub, Machine: "al pha", Key: k},
		"long":    {Hub: good.Hub, Machine: strings.Repeat("a", 25), Key: k},
		"key":     {Hub: good.Hub, Machine: "alpha"},
		// A transport the agent cannot capture could not be dropped on a stalled close.
		"transport": {Hub: good.Hub, Machine: "alpha", Key: k, Client: &http.Client{Transport: roundTripper(nil)}},
	} {
		if _, err := New(c); err == nil {
			t.Fatalf("%s: bad config accepted", name)
		}
	}
}

// The agent proves its key over exactly the enroll message the hub builds.
func TestEnroll(t *testing.T) {
	h := startHub(t)
	k := newKey(t)
	a, err := New(h.config(k))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := a.Enroll(ctx, "12345678"); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.enrolled == nil || !h.enrolled.Equal(&k.PublicKey) {
		t.Fatal("hub did not store the agent's key")
	}
	if len(h.requests) != 2 || h.requests[0].URL.Path != "/agent/enroll" || h.requests[1].URL.Path != "/agent/enroll/finish" {
		t.Fatal("enroll requests", len(h.requests))
	}
}

func TestEnrollRefused(t *testing.T) {
	h := startHub(t)
	a, err := New(h.config(newKey(t)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err = a.Enroll(ctx, "00000000")
	if err == nil || strings.Contains(err.Error(), "forbidden") {
		t.Fatal("wrong code: want a plain error without the hub's body", err)
	}
	for _, bad := range []string{`{"challenge":"AAAA"}`, `{"challenge":1}`, `{}`, `{"challenge":"` + b64(make([]byte, 32)) + `","x":1}`, `not json`,
		`{"challenge":"` + b64(make([]byte, 32)) + `"} }`, `{"challenge":"` + b64(make([]byte, 32)) + `"}]`} {
		h.mu.Lock()
		h.enrollBad = bad
		h.requests = nil
		h.mu.Unlock()
		if err := a.Enroll(ctx, "12345678"); err == nil {
			t.Fatalf("bad enroll answer %q accepted", bad)
		}
		h.mu.Lock()
		n := len(h.requests)
		h.mu.Unlock()
		if n != 1 {
			t.Fatalf("finish sent after bad answer %q", bad)
		}
	}
	for _, bad := range []string{"", "1234 5678", "12345678\n", strings.Repeat("1", 65)} {
		h.mu.Lock()
		h.requests = nil
		h.mu.Unlock()
		if err := a.Enroll(ctx, bad); err == nil {
			t.Fatalf("code %q accepted", bad)
		}
		h.mu.Lock()
		n := len(h.requests)
		h.mu.Unlock()
		if n != 0 {
			t.Fatalf("malformed code %q sent to the hub", bad)
		}
	}
}

// The agent never follows a redirect: its Origin and key proofs are for this hub only.
func TestEnrollRefusesRedirect(t *testing.T) {
	h := startHub(t)
	var hits atomic.Int32
	h.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	})
	a, err := New(h.config(newKey(t)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := a.Enroll(ctx, "12345678"); err == nil {
		t.Fatal("redirected enrollment succeeded")
	}
	if n := hits.Load(); n != 1 {
		t.Fatalf("redirect followed: %d requests", n)
	}
}

// roundTripper is any transport that is not an *http.Transport.
type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
