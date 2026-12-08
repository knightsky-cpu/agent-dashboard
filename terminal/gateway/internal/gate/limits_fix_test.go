package gate

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"net/http"
	"syscall"
	"testing"
	"time"
)

// Audit fix gateway-3: the gate runs before anything authenticates a request,
// so a body that trickles in must not hold the connection open: not while the
// gate reads it, nor while the server discards it after a refusal.
func TestFixSlowBodyIsCutOff(t *testing.T) {
	handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"POST"}}, MaxBodyBytes: 32, BodyTimeout: 200 * time.Millisecond}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("handler called") }))
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener")
	}
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	for _, c := range []struct {
		name, origin, length string
		status               int
	}{
		{"read by the gate", origin, "10", 400},
		{"refused before reading", "https://evil.invalid", "10", 403},
		{"announced too large", origin, "1000", 413},
	} {
		t.Run(c.name, func(t *testing.T) {
			conn, err := net.Dial("tcp", listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			fmt.Fprintf(conn, "POST /session HTTP/1.1\r\nHost: alpha.invalid:8843\r\nOrigin: %s\r\nContent-Type: application/json\r\nContent-Length: %s\r\n\r\n{", c.origin, c.length)
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			start := time.Now()
			resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
			if err != nil {
				t.Fatal("the slow body held the connection:", err)
			}
			resp.Body.Close()
			if resp.StatusCode != c.status || time.Since(start) > 2*time.Second {
				t.Fatal(resp.StatusCode, time.Since(start))
			}
		})
	}
}

// Once the whole body is in, the deadline is lifted, and a request with no
// body never gets one: a handler that runs longer than BodyTimeout keeps its
// request and its connection.
func TestFixReadBodyLiftsTheDeadline(t *testing.T) {
	alive := make(chan error, 1)
	handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET", "POST"}}, MaxBodyBytes: 32, BodyTimeout: 100 * time.Millisecond}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
		alive <- r.Context().Err()
		w.WriteHeader(204)
	}))
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("sandbox denies loopback listener")
	}
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	conn, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	br := bufio.NewReader(conn)
	for i := 0; i < 3; i++ { // the same connection serves the next request
		if i == 2 {
			fmt.Fprint(conn, "GET /session HTTP/1.1\r\nHost: alpha.invalid:8843\r\n\r\n")
		} else {
			fmt.Fprintf(conn, "POST /session HTTP/1.1\r\nHost: alpha.invalid:8843\r\nOrigin: %s\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}", origin)
		}
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		resp, err := http.ReadResponse(br, nil)
		if err != nil {
			t.Fatal(i, err)
		}
		resp.Body.Close()
		if resp.StatusCode != 204 {
			t.Fatal(i, resp.StatusCode)
		}
		if err := <-alive; err != nil {
			t.Fatal("the request was cut while its handler ran:", err)
		}
	}
}

func TestFixSourceNamesTheNearestProxyPeer(t *testing.T) {
	for _, c := range []struct {
		remote string
		xff    []string
		want   string
	}{
		{"127.0.0.1:5000", []string{"203.0.113.7"}, "203.0.113.7"},
		{"127.0.0.1:5000", []string{"203.0.113.9, 203.0.113.7"}, "203.0.113.7"},
		{"127.0.0.1:5000", []string{"203.0.113.9", "203.0.113.7"}, "203.0.113.7"},
		{"127.0.0.1:5000", []string{"fd7a:115c:a1e0::7"}, "fd7a:115c:a1e0::7"},
		{"127.0.0.1:5000", []string{"::ffff:203.0.113.7"}, "203.0.113.7"},
		{"127.0.0.1:5000", []string{"not-an-address"}, "127.0.0.1"},
		{"127.0.0.1:5000", nil, "127.0.0.1"},
		{"[::1]:5000", nil, "::1"},
		{"", nil, "local"},
		{"garbage", nil, "local"},
	} {
		r, _ := http.NewRequest("GET", "https://alpha.invalid/", nil)
		r.RemoteAddr = c.remote
		for _, v := range c.xff {
			r.Header.Add("X-Forwarded-For", v)
		}
		if got := Source(r); got != c.want {
			t.Errorf("Source(%q, %q) = %q; want %q", c.remote, c.xff, got, c.want)
		}
	}
}
