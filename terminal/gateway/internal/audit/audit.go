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
		Kind:    vocabulary(kind, []string{"session_created", "session_rotated", "session_ended", "ticket_minted", "ticket_used", "gate_rejected", "kill_switch", "device_enrolled", "step_up_ok", "step_up_refused", "device_key_added", "device_revoked_self", "device_revoked_other", "registry_reset", "passkey_added", "pairing_code_minted", "pairing_code_redeemed", "pairing_redemption_failed", "pairing_lockout", "device_paired"}),
		Session: l.tag("session", sessionID), Device: l.tag("device", deviceID),
		Route:  vocabulary(route, []string{"/", "/session", "/ticket", "/bootstrap", "/revoke", "/kill"}),
		Reason: vocabulary(reason, []string{"", "host", "origin", "fetch_site", "method", "body", "body_size", "cookie", "expired", "revoked", "rotated", "killed", "cleared", "webauthn_attestation_authdata", "webauthn_attestation_format", "webauthn_attestation_shape", "webauthn_attestation_size", "webauthn_attestation_statement", "webauthn_auth_at", "webauthn_auth_attested_short", "webauthn_auth_backup", "webauthn_auth_extensions", "webauthn_auth_rpid", "webauthn_auth_short", "webauthn_auth_trailing", "webauthn_auth_up", "webauthn_auth_uv", "webauthn_cbor_depth", "webauthn_cbor_items", "webauthn_cbor_key_order", "webauthn_cbor_length", "webauthn_cbor_noncanonical", "webauthn_cbor_trailing", "webauthn_cbor_truncated", "webauthn_cbor_type", "webauthn_client_challenge", "webauthn_client_cross_origin", "webauthn_client_json", "webauthn_client_origin", "webauthn_client_size", "webauthn_client_token_binding", "webauthn_client_top_origin", "webauthn_client_type", "webauthn_config_origin", "webauthn_config_rpid", "webauthn_cose_alg", "webauthn_cose_coordinate", "webauthn_cose_curve", "webauthn_cose_kty", "webauthn_cose_point", "webauthn_cose_shape", "webauthn_credential_id", "webauthn_sign_count", "webauthn_signature", "webauthn_stored_key", "device_bootstrap", "device_grant", "device_binding", "device_ceremony", "device_challenge", "device_challenge_limit", "device_label", "device_session", "device_credential", "device_duplicate_credential", "device_stale_step_up", "device_passkey_limit", "device_key", "device_key_limit", "device_duplicate_key", "device_entropy", "device_entropy_collision", "device_signature", "device_refused", "webauthn_client_utf8", "webauthn_cbor_utf8", "pairing_failure_1", "pairing_failure_2", "pairing_failure_3", "pairing_failure_4", "pairing_failure_5", "pairing_locked", "pairing_limit"}),
	}
	return json.NewEncoder(l.writer).Encode(event)
}
