package webauthn

import (
	"strconv"
	"strings"
)

// Error contains only a fixed reason code suitable for metadata-only audit.
// It never includes parser diagnostics or input bytes.
type Error struct{ Code string }

func (e Error) Error() string { return "webauthn: " + e.Code }
func fail(code string) error  { return Error{Code: code} }

type Config struct{ RPID, Origin string }
type Verifier struct{ config Config }

func NewVerifier(c Config) (*Verifier, error) {
	if len(c.RPID) > 253 {
		return nil, fail("config_rpid")
	}
	labels := strings.Split(c.RPID, ".")
	if len(labels) < 2 {
		return nil, fail("config_rpid")
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return nil, fail("config_rpid")
		}
		for _, ch := range label {
			if !(ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == '-') {
				return nil, fail("config_rpid")
			}
		}
	}
	last := labels[len(labels)-1]
	if last[0] < 'a' || last[0] > 'z' {
		return nil, fail("config_rpid")
	}
	prefix := "https://" + c.RPID
	if c.Origin != prefix {
		if !strings.HasPrefix(c.Origin, prefix+":") {
			return nil, fail("config_origin")
		}
		port := strings.TrimPrefix(c.Origin, prefix+":")
		if len(port) > 1 && port[0] == '0' {
			return nil, fail("config_origin")
		}
		for _, ch := range port {
			if ch < '0' || ch > '9' {
				return nil, fail("config_origin")
			}
		}
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return nil, fail("config_origin")
		}
	}
	return &Verifier{config: c}, nil
}
