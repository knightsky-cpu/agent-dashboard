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
	DeviceEnrolled
	StepUpOk
	StepUpRefused
	DeviceKeyAdded
	DeviceRevokedSelf
	DeviceRevokedOther
	RegistryReset
	PasskeyAdded
	PairingCodeMinted
	PairingCodeRedeemed
	PairingRedemptionFailed
	PairingLockout
	DevicePaired
	// The terminal agents (gateway-4).
	AgentEnrolled
	AgentEnrollRefused
	AgentRemoved
	AgentConnected
	AgentReplaced
	AgentDisconnected
	AgentRefused
	// AuditSuppressed marks the first unauthenticated line a source has over
	// its budget for the minute (gateway-2).
	AuditSuppressed
	// DeviceEndorsed: one device approved another's keys (TH1-5).
	DeviceEndorsed
)

type Route uint8

const (
	RootRoute Route = iota
	SessionRoute
	TicketRoute
	BootstrapRoute
	RevokeRoute
	KillRoute
	AgentEnrollRoute
	AgentConnectRoute
	AgentStreamRoute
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
	WebauthnAttestationAuthdata
	WebauthnAttestationFormat
	WebauthnAttestationShape
	WebauthnAttestationSize
	WebauthnAttestationStatement
	WebauthnAuthAt
	WebauthnAuthAttestedShort
	WebauthnAuthBackup
	WebauthnAuthExtensions
	WebauthnAuthRpid
	WebauthnAuthShort
	WebauthnAuthTrailing
	WebauthnAuthUp
	WebauthnAuthUv
	WebauthnCborDepth
	WebauthnCborItems
	WebauthnCborKeyOrder
	WebauthnCborLength
	WebauthnCborNoncanonical
	WebauthnCborTrailing
	WebauthnCborTruncated
	WebauthnCborType
	WebauthnClientChallenge
	WebauthnClientCrossOrigin
	WebauthnClientJson
	WebauthnClientOrigin
	WebauthnClientSize
	WebauthnClientTokenBinding
	WebauthnClientTopOrigin
	WebauthnClientType
	WebauthnConfigOrigin
	WebauthnConfigRpid
	WebauthnCoseAlg
	WebauthnCoseCoordinate
	WebauthnCoseCurve
	WebauthnCoseKty
	WebauthnCosePoint
	WebauthnCoseShape
	WebauthnCredentialId
	WebauthnSignCount
	WebauthnSignature
	WebauthnStoredKey
	DeviceBootstrap
	DeviceGrant
	DeviceBinding
	DeviceCeremony
	DeviceChallenge
	DeviceChallengeLimit
	DeviceLabel
	DeviceSession
	DeviceCredential
	DeviceDuplicateCredential
	DeviceStaleStepUp
	DevicePasskeyLimit
	DeviceKey
	DeviceKeyLimit
	DeviceDuplicateKey
	DeviceEntropy
	DeviceEntropyCollision
	DeviceSignature
	DeviceRefused
	WebauthnClientUtf8
	WebauthnCborUtf8
	PairingFailure1
	PairingFailure2
	PairingFailure3
	PairingFailure4
	PairingFailure5
	PairingLocked
	PairingLimit
	AgentCode
	AgentTaken
	AgentSignature
	// NotSaved: the change took effect but could not be saved (DS1).
	NotSaved
)

// Unauthenticated lines are refusals that no session, code or signature stands
// behind, which anyone who reaches the hub can cause. They are limited per
// source (gateway-2): at most unauthenticatedBurst a minute from one source.
// The first line over that budget is written as one audit_suppressed line
// instead, and the rest of the minute's are dropped. Authenticated actions are
// written with Record and never limited.
const (
	unauthenticatedBurst  = 20
	unauthenticatedWindow = time.Minute
	// maxSources bounds the minute's table: sources past it share one budget.
	maxSources = 4096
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
	// window starts the current minute; spent counts its unauthenticated
	// lines by source.
	window time.Time
	spent  map[string]int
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
	return l.write("", kind, sessionID, deviceID, "", route, reason)
}

// RecordAgent writes a terminal agent's event; its machine name is tagged in
// its own domain, as device IDs are in theirs (gateway-4).
func (l *Log) RecordAgent(kind Kind, machine string, route Route, reason Reason) error {
	return l.write("", kind, "", "", machine, route, reason)
}

// RecordFrom writes an unauthenticated line for a request from source (the
// peer's address, never written), within that source's budget. "" is an
// in-process caller, which is not limited.
func (l *Log) RecordFrom(source string, kind Kind, sessionID, deviceID string, route Route, reason Reason) error {
	return l.write(source, kind, sessionID, deviceID, "", route, reason)
}

// RecordAgentFrom is RecordAgent for an unauthenticated line from source.
func (l *Log) RecordAgentFrom(source string, kind Kind, machine string, route Route, reason Reason) error {
	return l.write(source, kind, "", "", machine, route, reason)
}

// spendLocked takes one line from source's budget for this minute: write it,
// write the suppression mark in its place, or drop it.
func (l *Log) spendLocked(source string) (write, mark bool) {
	now := l.now()
	if l.spent == nil || now.Before(l.window) || !now.Before(l.window.Add(unauthenticatedWindow)) {
		l.window, l.spent = now, make(map[string]int)
	}
	if _, ok := l.spent[source]; !ok && len(l.spent) >= maxSources {
		source = "" // past the table's size: one shared budget
	}
	l.spent[source]++
	n := l.spent[source]
	return n <= unauthenticatedBurst, n == unauthenticatedBurst+1
}

func (l *Log) write(source string, kind Kind, sessionID, deviceID, machine string, route Route, reason Reason) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if source != "" {
		write, mark := l.spendLocked(source)
		switch {
		case write:
		case mark:
			kind, sessionID, deviceID, machine = AuditSuppressed, "", "", ""
		default:
			return nil
		}
	}
	event := struct {
		Time    time.Time `json:"time"`
		Kind    string    `json:"kind"`
		Session string    `json:"session,omitempty"`
		Device  string    `json:"device,omitempty"`
		Agent   string    `json:"agent,omitempty"`
		Route   string    `json:"route"`
		Reason  string    `json:"reason,omitempty"`
	}{
		Time:    l.now().UTC(),
		Kind:    vocabulary(kind, []string{"session_created", "session_rotated", "session_ended", "ticket_minted", "ticket_used", "gate_rejected", "kill_switch", "device_enrolled", "step_up_ok", "step_up_refused", "device_key_added", "device_revoked_self", "device_revoked_other", "registry_reset", "passkey_added", "pairing_code_minted", "pairing_code_redeemed", "pairing_redemption_failed", "pairing_lockout", "device_paired", "agent_enrolled", "agent_enroll_refused", "agent_removed", "agent_connected", "agent_replaced", "agent_disconnected", "agent_refused", "audit_suppressed", "device_endorsed"}),
		Session: l.tag("session", sessionID), Device: l.tag("device", deviceID), Agent: l.tag("agent", machine),
		Route:  vocabulary(route, []string{"/", "/session", "/ticket", "/bootstrap", "/revoke", "/kill", "/agent/enroll", "/agent/connect", "/agent/stream"}),
		Reason: vocabulary(reason, []string{"", "host", "origin", "fetch_site", "method", "body", "body_size", "cookie", "expired", "revoked", "rotated", "killed", "cleared", "webauthn_attestation_authdata", "webauthn_attestation_format", "webauthn_attestation_shape", "webauthn_attestation_size", "webauthn_attestation_statement", "webauthn_auth_at", "webauthn_auth_attested_short", "webauthn_auth_backup", "webauthn_auth_extensions", "webauthn_auth_rpid", "webauthn_auth_short", "webauthn_auth_trailing", "webauthn_auth_up", "webauthn_auth_uv", "webauthn_cbor_depth", "webauthn_cbor_items", "webauthn_cbor_key_order", "webauthn_cbor_length", "webauthn_cbor_noncanonical", "webauthn_cbor_trailing", "webauthn_cbor_truncated", "webauthn_cbor_type", "webauthn_client_challenge", "webauthn_client_cross_origin", "webauthn_client_json", "webauthn_client_origin", "webauthn_client_size", "webauthn_client_token_binding", "webauthn_client_top_origin", "webauthn_client_type", "webauthn_config_origin", "webauthn_config_rpid", "webauthn_cose_alg", "webauthn_cose_coordinate", "webauthn_cose_curve", "webauthn_cose_kty", "webauthn_cose_point", "webauthn_cose_shape", "webauthn_credential_id", "webauthn_sign_count", "webauthn_signature", "webauthn_stored_key", "device_bootstrap", "device_grant", "device_binding", "device_ceremony", "device_challenge", "device_challenge_limit", "device_label", "device_session", "device_credential", "device_duplicate_credential", "device_stale_step_up", "device_passkey_limit", "device_key", "device_key_limit", "device_duplicate_key", "device_entropy", "device_entropy_collision", "device_signature", "device_refused", "webauthn_client_utf8", "webauthn_cbor_utf8", "pairing_failure_1", "pairing_failure_2", "pairing_failure_3", "pairing_failure_4", "pairing_failure_5", "pairing_locked", "pairing_limit", "agent_code", "agent_taken", "agent_signature", "not_saved"}),
	}
	return json.NewEncoder(l.writer).Encode(event)
}
