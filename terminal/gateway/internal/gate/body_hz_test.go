package gate

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"
)

// HZ TH1-9: the gate itself refuses anything after the one JSON object, so the
// API's own check of the same thing (its dispatch) is defence in depth. No
// handler runs for any of these bodies, and each one is audited as a bad body.
func TestHZGateRefusesTrailingDataBeforeTheHandler(t *testing.T) {
	for _, tail := range []string{"]", "}", "junk", " ]", `{"code":"x"}`, "\x00", " {}"} {
		t.Run(fmt.Sprintf("%q", tail), func(t *testing.T) {
			called := false
			handler := makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
			request := httptest.NewRequest("POST", origin+"/session", strings.NewReader(`{"code":"a"}`+tail))
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if called || response.Code != 400 {
				t.Fatalf("called=%v status=%d", called, response.Code)
			}
		})
	}
	// Trailing white space alone is still one object.
	called := false
	handler := makeGate(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	request := httptest.NewRequest("POST", origin+"/session", strings.NewReader("{\"code\":\"a\"} \n "))
	request.Header.Set("Origin", origin)
	request.Header.Set("Content-Type", "application/json")
	handler.ServeHTTP(httptest.NewRecorder(), request)
	if !called {
		t.Fatal("trailing white space refused")
	}
}

// HZ FT-178 F8 (M27): the body deadline covers a GET that carries a body too.
// A body that trickles in on a GET is cut off, whether the gate reads it or
// the server discards it after a refusal.
func TestHZSlowBodyOnGetIsCutOff(t *testing.T) {
	handler, err := New(Config{Hosts: []string{"alpha.invalid:8843"}, Origin: origin, Routes: map[string][]string{"/session": {"GET"}}, MaxBodyBytes: 32, BodyTimeout: 200 * time.Millisecond}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("handler called") }))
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
		name, host, length string
		status             int
	}{
		{"read by the gate", "alpha.invalid:8843", "10", 400},
		{"refused before reading", "beta.invalid:8843", "10", 403},
		{"announced too large", "alpha.invalid:8843", "1000", 413},
	} {
		t.Run(c.name, func(t *testing.T) {
			conn, err := net.Dial("tcp", listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			fmt.Fprintf(conn, "GET /session HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %s\r\n\r\n{", c.host, c.length)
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
