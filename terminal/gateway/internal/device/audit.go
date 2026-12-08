package device

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/webauthn"
	"errors"
)

func auditReason(err error) audit.Reason {
	if err == nil {
		return audit.NoReason
	}
	var web webauthn.Error
	if errors.As(err, &web) {
		switch web.Code {
		case "client_utf8":
			return audit.WebauthnClientUtf8
		case "cbor_utf8":
			return audit.WebauthnCborUtf8
		case "attestation_authdata":
			return audit.WebauthnAttestationAuthdata
		case "attestation_format":
			return audit.WebauthnAttestationFormat
		case "attestation_shape":
			return audit.WebauthnAttestationShape
		case "attestation_size":
			return audit.WebauthnAttestationSize
		case "attestation_statement":
			return audit.WebauthnAttestationStatement
		case "auth_at":
			return audit.WebauthnAuthAt
		case "auth_attested_short":
			return audit.WebauthnAuthAttestedShort
		case "auth_backup":
			return audit.WebauthnAuthBackup
		case "auth_extensions":
			return audit.WebauthnAuthExtensions
		case "auth_rpid":
			return audit.WebauthnAuthRpid
		case "auth_short":
			return audit.WebauthnAuthShort
		case "auth_trailing":
			return audit.WebauthnAuthTrailing
		case "auth_up":
			return audit.WebauthnAuthUp
		case "auth_uv":
			return audit.WebauthnAuthUv
		case "cbor_depth":
			return audit.WebauthnCborDepth
		case "cbor_items":
			return audit.WebauthnCborItems
		case "cbor_key_order":
			return audit.WebauthnCborKeyOrder
		case "cbor_length":
			return audit.WebauthnCborLength
		case "cbor_noncanonical":
			return audit.WebauthnCborNoncanonical
		case "cbor_trailing":
			return audit.WebauthnCborTrailing
		case "cbor_truncated":
			return audit.WebauthnCborTruncated
		case "cbor_type":
			return audit.WebauthnCborType
		case "client_challenge":
			return audit.WebauthnClientChallenge
		case "client_cross_origin":
			return audit.WebauthnClientCrossOrigin
		case "client_json":
			return audit.WebauthnClientJson
		case "client_origin":
			return audit.WebauthnClientOrigin
		case "client_size":
			return audit.WebauthnClientSize
		case "client_token_binding":
			return audit.WebauthnClientTokenBinding
		case "client_top_origin":
			return audit.WebauthnClientTopOrigin
		case "client_type":
			return audit.WebauthnClientType
		case "config_origin":
			return audit.WebauthnConfigOrigin
		case "config_rpid":
			return audit.WebauthnConfigRpid
		case "cose_alg":
			return audit.WebauthnCoseAlg
		case "cose_coordinate":
			return audit.WebauthnCoseCoordinate
		case "cose_curve":
			return audit.WebauthnCoseCurve
		case "cose_kty":
			return audit.WebauthnCoseKty
		case "cose_point":
			return audit.WebauthnCosePoint
		case "cose_shape":
			return audit.WebauthnCoseShape
		case "credential_id":
			return audit.WebauthnCredentialId
		case "sign_count":
			return audit.WebauthnSignCount
		case "signature":
			return audit.WebauthnSignature
		case "stored_key":
			return audit.WebauthnStoredKey
		}
	}
	switch err.Error() {
	case "device: pairing limit":
		return audit.PairingLimit
	case "device: pairing refused":
		return audit.DeviceRefused
	case "device: bootstrap":
		return audit.DeviceBootstrap
	case "device: grant":
		return audit.DeviceGrant
	case "device: binding":
		return audit.DeviceBinding
	case "device: ceremony":
		return audit.DeviceCeremony
	case "device: challenge":
		return audit.DeviceChallenge
	case "device: challenge limit":
		return audit.DeviceChallengeLimit
	case "device: label":
		return audit.DeviceLabel
	case "device: session":
		return audit.DeviceSession
	case "device: credential":
		return audit.DeviceCredential
	case "device: duplicate credential":
		return audit.DeviceDuplicateCredential
	case "device: stale step-up":
		return audit.DeviceStaleStepUp
	case "device: passkey limit":
		return audit.DevicePasskeyLimit
	case "device: key":
		return audit.DeviceKey
	case "device: key limit":
		return audit.DeviceKeyLimit
	case "device: duplicate key":
		return audit.DeviceDuplicateKey
	case "device: entropy":
		return audit.DeviceEntropy
	case "device: entropy collision":
		return audit.DeviceEntropyCollision
	case "device: signature":
		return audit.DeviceSignature
	case "device: refused":
		return audit.DeviceRefused
	case "device: killed":
		return audit.Killed
	case "device: revoked":
		return audit.Revoked
	}
	return audit.DeviceRefused
}
func (r *Registry) record(kind audit.Kind, sid, did string, reason audit.Reason) {
	if r.config.Audit != nil {
		_ = r.config.Audit.Record(kind, sid, did, audit.RootRoute, reason)
	}
}
func (r *Registry) recordStep(sid, did string, err error) {
	r.recordStepFrom("", sid, did, err)
}

// recordFrom writes an unauthenticated refusal from source, within that
// source's budget of audit lines (gateway-2).
func (r *Registry) recordFrom(source string, kind audit.Kind, sid, did string, reason audit.Reason) {
	if r.config.Audit != nil {
		_ = r.config.Audit.RecordFrom(source, kind, sid, did, audit.RootRoute, reason)
	}
}

// recordStepFrom: a refused sign-in from source is unauthenticated and
// limited; a session opened is always written.
func (r *Registry) recordStepFrom(source, sid, did string, err error) {
	if err != nil {
		r.recordFrom(source, audit.StepUpRefused, sid, did, auditReason(err))
		return
	}
	r.record(audit.StepUpOk, sid, did, audit.NoReason)
}
