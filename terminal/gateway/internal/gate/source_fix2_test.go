package gate

import (
	"net/http"
	"testing"
)

// Review 178 F9: X-Forwarded-For names the source only when the connection
// comes from loopback, as `tailscale serve`'s does. A client that reaches the
// listener from anywhere else is named by its own address, whatever header it
// sends.
func TestFix2ForwardedForIsTrustedOnlyFromLoopback(t *testing.T) {
	for _, c := range []struct {
		remote string
		xff    []string
		want   string
	}{
		// Behind tailscale serve: unchanged.
		{"127.0.0.1:5000", []string{"203.0.113.7"}, "203.0.113.7"},
		{"127.0.0.9:5000", []string{"203.0.113.7"}, "203.0.113.7"},
		{"[::1]:5000", []string{"203.0.113.7"}, "203.0.113.7"},
		{"[::ffff:127.0.0.1]:5000", []string{"203.0.113.7"}, "203.0.113.7"},
		// From elsewhere: the header is ignored.
		{"203.0.113.5:5000", []string{"203.0.113.7"}, "203.0.113.5"},
		{"192.0.2.1:1234", []string{"203.0.113.9, 203.0.113.7"}, "192.0.2.1"},
		{"[fd7a:115c:a1e0::5]:5000", []string{"203.0.113.7"}, "fd7a:115c:a1e0::5"},
		// A remote address that is not an address is not loopback.
		{"localhost:5000", []string{"203.0.113.7"}, "localhost"},
		{"garbage", []string{"203.0.113.7"}, "local"},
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
