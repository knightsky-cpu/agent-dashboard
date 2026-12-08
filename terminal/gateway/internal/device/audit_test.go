package device

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

func TestRegistryAuditEventsAndPrivacy(t *testing.T) {
	f := setup(t)
	var out bytes.Buffer
	log, e := audit.New(&out, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = log
	d, s := enroll(t, f, 1)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	id, cd, ad, sig := assertion(1, ch, 1)
	if _, e = f.r.StepUp(s.ID, ch, id, cd, ad, nil); e == nil {
		t.Fatal("invalid signature")
	}
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	pch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
	pcd, ao := registration(3, pch)
	if e = f.r.AddPasskey(s.ID, pch, pcd, ao); e != nil {
		t.Fatal(e)
	}
	other, _ := enroll(t, f, 2)
	if e = f.r.Revoke(s.ID, other.ID); e != nil {
		t.Fatal(e)
	}
	if e = f.r.Revoke(s.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	if e = f.r.Reset(); e != nil {
		t.Fatal(e)
	}
	decoder := json.NewDecoder(bytes.NewReader(out.Bytes()))
	counts := map[string]int{}
	refused := false
	var enrolledTags []string
	for decoder.More() {
		var event map[string]any
		if e = decoder.Decode(&event); e != nil {
			t.Fatal(e)
		}
		counts[event["kind"].(string)]++
		if event["kind"] == "device_enrolled" {
			enrolledTags = append(enrolledTags, event["device"].(string))
		}
		if event["kind"] == "device_revoked_self" && event["device"] != enrolledTags[0] {
			t.Error("self revoke mislabeled")
		}
		if event["kind"] == "device_revoked_other" && event["device"] != enrolledTags[1] {
			t.Error("other revoke mislabeled")
		}
		if event["kind"] == "step_up_refused" {
			refused = event["reason"] == "webauthn_signature"
		}
		for _, field := range []string{"session", "device"} {
			if tag, ok := event[field]; ok && len(tag.(string)) != 24 {
				t.Fatal("not a shortened tag")
			}
		}
	}
	for _, kind := range []string{"device_enrolled", "step_up_ok", "step_up_refused", "device_key_added", "passkey_added", "device_revoked_other", "device_revoked_self", "registry_reset"} {
		want := 1
		if kind == "device_enrolled" {
			want = 2
		}
		if counts[kind] != want {
			t.Errorf("%s count=%d, want %d", kind, counts[kind], want)
		}
	}
	if !refused {
		t.Error("verifier reason missing")
	}
	for _, secret := range []string{d.ID, s.ID, string(ch), string(cd), string(ad), string(sig), string(ao), "lane-1"} {
		if len(secret) > 0 && strings.Contains(out.String(), secret) {
			t.Fatal("raw ceremony data or identifier leaked")
		}
	}
}

type reenterWriter struct{ call func() }

func (w reenterWriter) Write(b []byte) (int, error) { w.call(); return len(b), nil }
func TestRegistryAuditOutsideLock(t *testing.T) {
	f := setup(t)
	done := make(chan struct{})
	log, e := audit.New(reenterWriter{func() { _ = f.r.StepUpFresh("missing", time.Minute) }}, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{4}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = log
	go func() {
		defer close(done)
		g := f.grant(t)
		ch := challenge(t, f.r, Binding{GrantID: g}, Register)
		cd, ao := registration(1, ch)
		if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e != nil {
			t.Error(e)
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("registry audit held registry lock")
	}
}
func TestAuditReasonFallbackAndRegistryReasons(t *testing.T) {
	if auditReason(webauthn.Error{Code: "input-secret"}) != audit.DeviceRefused || auditReason(errors.New("input-secret")) != audit.DeviceRefused {
		t.Fatal("open vocabulary")
	}
	if auditReason(errors.New("device: stale step-up")) != audit.DeviceStaleStepUp {
		t.Fatal("freshness reason missing")
	}
	if auditReason(nil) != audit.NoReason {
		t.Fatal("success has refusal reason")
	}
}

func TestEveryWebAuthnAndRegistryReasonMaps(t *testing.T) {
	for _, c := range []struct {
		code string
		want audit.Reason
	}{{"attestation_authdata", audit.WebauthnAttestationAuthdata}, {"attestation_format", audit.WebauthnAttestationFormat}, {"attestation_shape", audit.WebauthnAttestationShape}, {"attestation_size", audit.WebauthnAttestationSize}, {"attestation_statement", audit.WebauthnAttestationStatement}, {"auth_at", audit.WebauthnAuthAt}, {"auth_attested_short", audit.WebauthnAuthAttestedShort}, {"auth_backup", audit.WebauthnAuthBackup}, {"auth_extensions", audit.WebauthnAuthExtensions}, {"auth_rpid", audit.WebauthnAuthRpid}, {"auth_short", audit.WebauthnAuthShort}, {"auth_trailing", audit.WebauthnAuthTrailing}, {"auth_up", audit.WebauthnAuthUp}, {"auth_uv", audit.WebauthnAuthUv}, {"cbor_depth", audit.WebauthnCborDepth}, {"cbor_items", audit.WebauthnCborItems}, {"cbor_key_order", audit.WebauthnCborKeyOrder}, {"cbor_length", audit.WebauthnCborLength}, {"cbor_noncanonical", audit.WebauthnCborNoncanonical}, {"cbor_trailing", audit.WebauthnCborTrailing}, {"cbor_truncated", audit.WebauthnCborTruncated}, {"cbor_type", audit.WebauthnCborType}, {"client_challenge", audit.WebauthnClientChallenge}, {"client_cross_origin", audit.WebauthnClientCrossOrigin}, {"client_json", audit.WebauthnClientJson}, {"client_origin", audit.WebauthnClientOrigin}, {"client_size", audit.WebauthnClientSize}, {"client_token_binding", audit.WebauthnClientTokenBinding}, {"client_top_origin", audit.WebauthnClientTopOrigin}, {"client_type", audit.WebauthnClientType}, {"config_origin", audit.WebauthnConfigOrigin}, {"config_rpid", audit.WebauthnConfigRpid}, {"cose_alg", audit.WebauthnCoseAlg}, {"cose_coordinate", audit.WebauthnCoseCoordinate}, {"cose_curve", audit.WebauthnCoseCurve}, {"cose_kty", audit.WebauthnCoseKty}, {"cose_point", audit.WebauthnCosePoint}, {"cose_shape", audit.WebauthnCoseShape}, {"credential_id", audit.WebauthnCredentialId}, {"sign_count", audit.WebauthnSignCount}, {"signature", audit.WebauthnSignature}, {"stored_key", audit.WebauthnStoredKey}} {
		if got := auditReason(webauthn.Error{Code: c.code}); got != c.want {
			t.Errorf("%s mapped to %v", c.code, got)
		}
	}
	for _, c := range []struct {
		message string
		want    audit.Reason
	}{{"device: bootstrap", audit.DeviceBootstrap}, {"device: grant", audit.DeviceGrant}, {"device: binding", audit.DeviceBinding}, {"device: ceremony", audit.DeviceCeremony}, {"device: challenge", audit.DeviceChallenge}, {"device: challenge limit", audit.DeviceChallengeLimit}, {"device: label", audit.DeviceLabel}, {"device: session", audit.DeviceSession}, {"device: credential", audit.DeviceCredential}, {"device: duplicate credential", audit.DeviceDuplicateCredential}, {"device: stale step-up", audit.DeviceStaleStepUp}, {"device: passkey limit", audit.DevicePasskeyLimit}, {"device: key", audit.DeviceKey}, {"device: key limit", audit.DeviceKeyLimit}, {"device: duplicate key", audit.DeviceDuplicateKey}, {"device: entropy", audit.DeviceEntropy}, {"device: entropy collision", audit.DeviceEntropyCollision}, {"device: signature", audit.DeviceSignature}, {"device: refused", audit.DeviceRefused}, {"device: killed", audit.Killed}, {"device: revoked", audit.Revoked}} {
		if got := auditReason(errors.New(c.message)); got != c.want {
			t.Errorf("%s mapped to %v", c.message, got)
		}
	}
}
