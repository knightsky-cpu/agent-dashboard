// Package gate validates the terminal origin's HTTP boundary before dispatch.
package gate

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

const CookieName = "__Host-terminal"

// bodyTimeout is the default time to read a request body (gateway-3).
const bodyTimeout = 10 * time.Second

type Config struct {
	Hosts        []string
	Origin       string
	Routes       map[string][]string
	MaxBodyBytes int64
	Audit        *audit.Log
	// BodyTimeout bounds the time to read a request's body (0: bodyTimeout).
	BodyTimeout time.Duration
}

// New snapshots the allow-lists. This package neither authenticates a session
// nor registers routes; the later wiring pass supplies authorised handlers.
func New(config Config, next http.Handler) (http.Handler, error) {
	origin, err := url.Parse(config.Origin)
	if err != nil || origin.Scheme != "https" || origin.Host == "" || origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" || origin.Opaque != "" || origin.ForceQuery || next == nil || config.MaxBodyBytes <= 0 || config.MaxBodyBytes == math.MaxInt64 || len(config.Hosts) == 0 || len(config.Routes) == 0 {
		return nil, errors.New("invalid gate configuration")
	}
	hosts := make(map[string]bool, len(config.Hosts))
	for _, host := range config.Hosts {
		if host == "" || strings.ContainsAny(host, "/\\?#@ \t\r\n") {
			return nil, errors.New("invalid gate host")
		}
		hosts[host] = true
	}
	if !hosts[origin.Host] {
		return nil, errors.New("origin host must be allowed")
	}
	routes := make(map[string][]string, len(config.Routes))
	for path, methods := range config.Routes {
		if !strings.HasPrefix(path, "/") || strings.ContainsAny(path, "?#") || len(methods) == 0 {
			return nil, errors.New("invalid gate route")
		}
		routes[path] = append([]string(nil), methods...)
	}
	timeout := config.BodyTimeout
	if timeout <= 0 {
		timeout = bodyTimeout
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secureHeaders(w.Header())
		w = &secureWriter{ResponseWriter: w}
		defer func() { secureHeaders(w.Header()) }()
		// Nothing has authenticated the request yet: its body, if any, must
		// arrive within the timeout, whether the gate reads it or the server
		// discards it after a refusal; a body that trickles in is cut off
		// rather than holding the connection (gateway-3). net/http lifts the
		// deadline itself once the body has been read to its end, so no
		// handler runs under it (TestFixReadBodyLiftsTheDeadline). A writer
		// without deadlines (a test's recorder) has none.
		if r.Body != nil && r.Body != http.NoBody {
			_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(timeout))
		}
		reject := func(status int, reason audit.Reason) {
			// No session is checked yet: within the source's budget (gateway-2).
			if config.Audit != nil {
				_ = config.Audit.RecordFrom(Source(r), audit.GateRejected, "", "", auditRoute(r.URL.Path), reason)
			}
			http.Error(w, http.StatusText(status), status)
		}
		if !hosts[r.Host] {
			reject(http.StatusForbidden, audit.BadHost)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			values := r.Header.Values("Origin")
			if len(values) != 1 || values[0] != config.Origin {
				reject(http.StatusForbidden, audit.BadOrigin)
				return
			}
		}
		if values, present := r.Header["Sec-Fetch-Site"]; present {
			if len(values) != 1 || (values[0] != "same-origin" && values[0] != "none") {
				reject(http.StatusForbidden, audit.BadFetchSite)
				return
			}
		}
		methods, exists := routes[r.URL.Path]
		if !exists {
			reject(http.StatusNotFound, audit.BadMethod)
			return
		}
		allowed := false
		for _, method := range methods {
			if method == r.Method {
				allowed = true
				break
			}
		}
		if !allowed {
			w.Header().Set("Allow", strings.Join(methods, ", "))
			reject(http.StatusMethodNotAllowed, audit.BadMethod)
			return
		}
		if _, err := SessionCookie(r); err != nil {
			reject(http.StatusBadRequest, audit.BadCookie)
			return
		}
		needsBody := r.Method != http.MethodGet && r.Method != http.MethodHead
		if needsBody || (r.Body != nil && r.Body != http.NoBody) {
			if r.ContentLength > config.MaxBodyBytes {
				reject(http.StatusRequestEntityTooLarge, audit.BodyTooLarge)
				return
			}
			var data []byte
			var bodyErr error
			if r.Body != nil {
				data, bodyErr = io.ReadAll(io.LimitReader(r.Body, config.MaxBodyBytes+1))
			}
			if int64(len(data)) > config.MaxBodyBytes {
				reject(http.StatusRequestEntityTooLarge, audit.BodyTooLarge)
				return
			}
			if bodyErr != nil {
				reject(http.StatusBadRequest, audit.BadBody)
				return
			}
			if len(data) > 0 || needsBody {
				values := r.Header.Values("Content-Type")
				if len(values) != 1 {
					reject(http.StatusUnsupportedMediaType, audit.BadBody)
					return
				}
				mediaType, _, err := mime.ParseMediaType(values[0])
				if err != nil || mediaType != "application/json" {
					reject(http.StatusUnsupportedMediaType, audit.BadBody)
					return
				}
				var object map[string]json.RawMessage
				if json.Unmarshal(data, &object) != nil || object == nil {
					reject(http.StatusBadRequest, audit.BadBody)
					return
				}
			}
			r.Body = io.NopCloser(bytes.NewReader(data))
		}
		next.ServeHTTP(w, r)
	}), nil
}

// Source names the peer a request came from, for the per-source limits
// (gateway-2, gateway-3). `tailscale serve`, the only way in, connects from
// loopback and puts the tailnet peer's address in X-Forwarded-For; the last
// address there is the one the nearest proxy added, so a client cannot choose
// it. The header is trusted only on a loopback connection (review 178 F9): a
// client that reaches the listener from anywhere else is named by its own
// address. A request from loopback without the header came straight from
// this machine. Never "".
//
// Known limit: a local process on this machine that connects to the loopback
// listener directly, past tailscale serve, can forge the header and so pick
// its source. That is accepted: such a process already runs on the hub.
func Source(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = ""
	}
	if remote, err := netip.ParseAddr(host); err == nil && remote.Unmap().IsLoopback() {
		if values := r.Header.Values("X-Forwarded-For"); len(values) > 0 {
			parts := strings.Split(values[len(values)-1], ",")
			if addr, err := netip.ParseAddr(strings.TrimSpace(parts[len(parts)-1])); err == nil {
				return addr.Unmap().String()
			}
		}
	}
	if host != "" {
		return host
	}
	return "local"
}

// Cookie headers do not carry Secure, Path or Domain attributes: these are
// enforced when issuing the cookie below, with the browser's __Host- contract.
// All names are checked before selecting ours, including names we do not read.
func SessionCookie(r *http.Request) (string, error) {
	seen := make(map[string]bool)
	result := ""
	for _, header := range r.Header.Values("Cookie") {
		for _, part := range strings.Split(header, ";") {
			part = strings.Trim(part, " \t")
			if part == "" {
				return "", errors.New("invalid cookie")
			}
			name, value, ok := strings.Cut(part, "=")
			if !ok || name == "" || seen[name] {
				return "", errors.New("invalid or duplicate cookie")
			}
			cookie := http.Cookie{Name: name, Value: value}
			if cookie.Valid() != nil {
				return "", errors.New("invalid cookie")
			}
			seen[name] = true
			if name == CookieName {
				result = value
			}
		}
	}
	return result, nil
}

// SetSessionCookie accepts a server-minted ID, never an inbound client ID.
// A negative maxAge deletes the cookie with the same security attributes.
func SetSessionCookie(w http.ResponseWriter, id string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: CookieName, Value: id, Secure: true, HttpOnly: true, Path: "/", SameSite: http.SameSiteStrictMode, MaxAge: maxAge})
}

func auditRoute(path string) audit.Route {
	switch path {
	case "/":
		return audit.RootRoute
	case "/session":
		return audit.SessionRoute
	case "/ticket":
		return audit.TicketRoute
	case "/bootstrap":
		return audit.BootstrapRoute
	case "/revoke":
		return audit.RevokeRoute
	case "/kill":
		return audit.KillRoute
	default:
		return audit.Route(255)
	}
}

// Unwrap preserves net/http response-controller support and the pinned
// WebSocket library's hijacker lookup without claiming unsupported interfaces.
type secureWriter struct {
	http.ResponseWriter
	committed bool
}

func (w *secureWriter) Unwrap() http.ResponseWriter {
	secureHeaders(w.Header())
	return w.ResponseWriter
}
func (w *secureWriter) WriteHeader(status int) {
	secureHeaders(w.Header())
	w.ResponseWriter.WriteHeader(status)
	if status >= 200 || status == http.StatusSwitchingProtocols {
		w.committed = true
	}
}
func (w *secureWriter) Write(data []byte) (int, error) {
	if !w.committed {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(data)
}
func secureHeaders(header http.Header) {
	header.Set("Content-Security-Policy", "frame-ancestors 'none'")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Referrer-Policy", "no-referrer")
	// Also covers rejected requests and responses that create a session.
	header.Set("Cache-Control", "no-store")
}
