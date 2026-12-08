package audit

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// Each additive value must emit its fixed name, with only tags for identifiers.
func TestDeviceVocabularyAndPrivacy(t *testing.T) {
	kinds := []string{"device_enrolled", "step_up_ok", "step_up_refused", "device_key_added", "device_revoked_self", "device_revoked_other", "registry_reset", "passkey_added"}
	reasons := []string{"webauthn_attestation_authdata", "webauthn_attestation_format", "webauthn_attestation_shape", "webauthn_attestation_size", "webauthn_attestation_statement", "webauthn_auth_at", "webauthn_auth_attested_short", "webauthn_auth_backup", "webauthn_auth_extensions", "webauthn_auth_rpid", "webauthn_auth_short", "webauthn_auth_trailing", "webauthn_auth_up", "webauthn_auth_uv", "webauthn_cbor_depth", "webauthn_cbor_items", "webauthn_cbor_key_order", "webauthn_cbor_length", "webauthn_cbor_noncanonical", "webauthn_cbor_trailing", "webauthn_cbor_truncated", "webauthn_cbor_type", "webauthn_client_challenge", "webauthn_client_cross_origin", "webauthn_client_json", "webauthn_client_origin", "webauthn_client_size", "webauthn_client_token_binding", "webauthn_client_top_origin", "webauthn_client_type", "webauthn_config_origin", "webauthn_config_rpid", "webauthn_cose_alg", "webauthn_cose_coordinate", "webauthn_cose_curve", "webauthn_cose_kty", "webauthn_cose_point", "webauthn_cose_shape", "webauthn_credential_id", "webauthn_sign_count", "webauthn_signature", "webauthn_stored_key", "device_bootstrap", "device_grant", "device_binding", "device_ceremony", "device_challenge", "device_challenge_limit", "device_label", "device_session", "device_credential", "device_duplicate_credential", "device_stale_step_up", "device_passkey_limit", "device_key", "device_key_limit", "device_duplicate_key", "device_entropy", "device_entropy_collision", "device_signature", "device_refused"}
	for i, name := range kinds {
		t.Run(name, func(t *testing.T) {
			var out bytes.Buffer
			l, e := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
			if e != nil {
				t.Fatal(e)
			}
			if e = l.Record(Kind(7+i), "challenge-secret", "public-key-secret", RootRoute, NoReason); e != nil {
				t.Fatal(e)
			}
			var event map[string]any
			if e = json.Unmarshal(out.Bytes(), &event); e != nil {
				t.Fatal(e)
			}
			if event["kind"] != name {
				t.Fatalf("kind=%v, want %s", event["kind"], name)
			}
			if strings.Contains(out.String(), "secret") {
				t.Fatal("raw secret leaked")
			}
			if len(event["session"].(string)) != 24 || len(event["device"].(string)) != 24 {
				t.Fatal("tags missing")
			}
		})
	}
	for i, name := range reasons {
		t.Run(name, func(t *testing.T) {
			var out bytes.Buffer
			l, e := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{4}, 32)))
			if e != nil {
				t.Fatal(e)
			}
			if e = l.Record(Kind(9), "signature-secret", "body-secret", RootRoute, Reason(13+i)); e != nil {
				t.Fatal(e)
			}
			var event map[string]any
			if e = json.Unmarshal(out.Bytes(), &event); e != nil {
				t.Fatal(e)
			}
			if event["reason"] != name {
				t.Fatalf("reason=%v, want %s", event["reason"], name)
			}
			if strings.Contains(out.String(), "secret") {
				t.Fatal("raw secret leaked")
			}
		})
	}
}

func TestUTF8ReasonsAreAdditiveAndPrivate(t *testing.T) {
	for _, c := range []struct {
		reason Reason
		name   string
	}{
		{WebauthnClientUtf8, "webauthn_client_utf8"},
		{WebauthnCborUtf8, "webauthn_cbor_utf8"},
	} {
		var out bytes.Buffer
		log, err := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
		if err != nil {
			t.Fatal(err)
		}
		if err := log.Record(StepUpRefused, "client-secret", "cbor-secret", RootRoute, c.reason); err != nil {
			t.Fatal(err)
		}
		var event map[string]any
		if err := json.Unmarshal(out.Bytes(), &event); err != nil {
			t.Fatal(err)
		}
		if event["reason"] != c.name || event["kind"] != "step_up_refused" {
			t.Fatal("UTF-8 reason name missing", event)
		}
		if strings.Contains(out.String(), "secret") {
			t.Fatal("raw identifier leaked")
		}
		if len(event["session"].(string)) != 24 || len(event["device"].(string)) != 24 {
			t.Fatal("tags missing")
		}
	}
}
