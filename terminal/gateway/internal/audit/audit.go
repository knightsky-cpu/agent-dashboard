// Package audit accepts only fixed metadata vocabularies and hashes identifiers.
package audit

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"
)

type Kind uint8

const (
	SessionCreated Kind = iota
	SessionRotated
	SessionEnded
	TicketMinted
	TicketUsed
	GateRejected
	KillSwitch
)

type Route uint8

const (
	RootRoute Route = iota
	SessionRoute
	TicketRoute
	BootstrapRoute
	RevokeRoute
	KillRoute
)

type Reason uint8

const (
	NoReason Reason = iota
	BadHost
	BadOrigin
	BadFetchSite
	BadMethod
	BadBody
	BodyTooLarge
	BadCookie
	Expired
	Revoked
	Rotated
	Killed
	Cleared
)

// Log writes JSON lines. Identifiers are HMAC tags with a fresh per-log key;
// neither caller strings nor arbitrary routes, reasons or event names are logged.
// Route values describe endpoint templates, so queries and dynamic path segments
// cannot enter the log. The caller owns the writer and its retention policy.
type Log struct {
	mu     sync.Mutex
	writer io.Writer
	now    func() time.Time
	key    [32]byte
}

func New(writer io.Writer, now func() time.Time, random io.Reader) (*Log, error) {
	if writer == nil {
		return nil, errors.New("audit writer required")
	}
	if now == nil {
		now = time.Now
	}
	if random == nil {
		random = rand.Reader
	}
	log := &Log{writer: writer, now: now}
	if _, err := io.ReadFull(random, log.key[:]); err != nil {
		return nil, errors.New("audit entropy unavailable")
	}
	return log, nil
}

func (l *Log) tag(domain, value string) string {
	if value == "" {
		return ""
	}
	hash := hmac.New(sha256.New, l.key[:])
	hash.Write([]byte(domain))
	hash.Write([]byte{0})
	hash.Write([]byte(value))
	return hex.EncodeToString(hash.Sum(nil)[:12])
}

func vocabulary[T ~uint8](value T, words []string) string {
	if int(value) >= len(words) {
		return "unknown"
	}
	return words[value]
}

func (l *Log) Record(kind Kind, sessionID, deviceID string, route Route, reason Reason) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	event := struct {
		Time    time.Time `json:"time"`
		Kind    string    `json:"kind"`
		Session string    `json:"session,omitempty"`
		Device  string    `json:"device,omitempty"`
		Route   string    `json:"route"`
		Reason  string    `json:"reason,omitempty"`
	}{
		Time:    l.now().UTC(),
		Kind:    vocabulary(kind, []string{"session_created", "session_rotated", "session_ended", "ticket_minted", "ticket_used", "gate_rejected", "kill_switch"}),
		Session: l.tag("session", sessionID), Device: l.tag("device", deviceID),
		Route:  vocabulary(route, []string{"/", "/session", "/ticket", "/bootstrap", "/revoke", "/kill"}),
		Reason: vocabulary(reason, []string{"", "host", "origin", "fetch_site", "method", "body", "body_size", "cookie", "expired", "revoked", "rotated", "killed", "cleared"}),
	}
	return json.NewEncoder(l.writer).Encode(event)
}
