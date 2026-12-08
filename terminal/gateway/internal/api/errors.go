package api

import (
	"bufio"
	"encoding/json"
	"net"
	"net/http"
	"strings"
)

// jsonErrors turns refusals written by the gate and the WebSocket bridge
// (http.Error's text) into the contract's {"error": code}. Replies that are
// already JSON, and every success, pass through unchanged.
// Only the first final status is sent: a later WriteHeader, or one after the
// body has started, is dropped and never adds a second body.
type jsonErrors struct {
	http.ResponseWriter
	swallow bool
	wrote   bool
}

func errorCode(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "unauthorized"
	case http.StatusForbidden:
		return "forbidden"
	case http.StatusNotFound:
		return "not_found"
	case http.StatusConflict:
		return "limit"
	case http.StatusServiceUnavailable:
		return "unavailable"
	}
	if status >= 500 {
		return "unavailable"
	}
	return "bad_request"
}

func (w *jsonErrors) WriteHeader(status int) {
	if w.wrote {
		return
	}
	// 1xx replies other than 101 are interim: a final status still follows.
	w.wrote = status >= 200 || status == http.StatusSwitchingProtocols
	h := w.Header()
	if status < 400 || strings.HasPrefix(h.Get("Content-Type"), "application/json") {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	body, _ := json.Marshal(map[string]string{"error": errorCode(status)})
	h.Set("Content-Type", "application/json")
	h.Del("Content-Length")
	w.ResponseWriter.WriteHeader(status)
	_, _ = w.ResponseWriter.Write(append(body, '\n'))
	w.swallow = true
}

func (w *jsonErrors) Write(b []byte) (int, error) {
	if w.swallow {
		return len(b), nil
	}
	// A body without a status is an implicit 200.
	w.wrote = true
	return w.ResponseWriter.Write(b)
}

func (w *jsonErrors) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Hijack lets the WebSocket upgrade reach the connection underneath.
func (w *jsonErrors) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return http.NewResponseController(w.ResponseWriter).Hijack()
}

func (w *jsonErrors) Flush() { _ = http.NewResponseController(w.ResponseWriter).Flush() }
