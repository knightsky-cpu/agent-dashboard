package webauthn

import (
	"bytes"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"io"
	"unicode/utf8"
)

var challengeEqual = func(a, b []byte) bool { return subtle.ConstantTimeCompare(a, b) == 1 }

// jsonValue walks all objects, including ignored fields, before interpreting
// ceremony fields. encoding/json alone silently accepts duplicate object keys.
func jsonValue(d *json.Decoder) (any, error) {
	tok, err := d.Token()
	if err != nil {
		return nil, err
	}
	delim, container := tok.(json.Delim)
	if !container {
		return tok, nil
	}
	switch delim {
	case '{':
		obj := make(map[string]any)
		for d.More() {
			k, err := d.Token()
			if err != nil {
				return nil, err
			}
			key, ok := k.(string)
			if !ok {
				return nil, fail("client_json")
			}
			if _, exists := obj[key]; exists {
				return nil, fail("client_json")
			}
			value, err := jsonValue(d)
			if err != nil {
				return nil, err
			}
			obj[key] = value
		}
		_, err := d.Token()
		return obj, err
	case '[':
		for d.More() {
			if _, err := jsonValue(d); err != nil {
				return nil, err
			}
		}
		_, err := d.Token()
		return []any{}, err
	default:
		return nil, fail("client_json")
	}
}
func (v *Verifier) clientData(challenge, b []byte, kind string) error {
	if len(challenge) < 16 {
		return fail("client_challenge")
	}
	if len(b) > 4096 {
		return fail("client_size")
	}
	if !utf8.Valid(b) {
		return fail("client_utf8")
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	value, err := jsonValue(d)
	if err != nil {
		return fail("client_json")
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return fail("client_json")
	}
	if _, err = d.Token(); err != io.EOF {
		return fail("client_json")
	}
	if obj["type"] != kind {
		return fail("client_type")
	}
	encoded, ok := obj["challenge"].(string)
	if !ok {
		return fail("client_challenge")
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || base64.RawURLEncoding.EncodeToString(decoded) != encoded {
		return fail("client_challenge")
	}
	if !challengeEqual(decoded, challenge) {
		return fail("client_challenge")
	}
	if obj["origin"] != v.config.Origin {
		return fail("client_origin")
	}
	if cross, present := obj["crossOrigin"]; present && cross != false {
		return fail("client_cross_origin")
	}
	if _, present := obj["topOrigin"]; present {
		return fail("client_top_origin")
	}
	if binding, present := obj["tokenBinding"]; present {
		value, ok := binding.(map[string]any)
		if !ok || (value["status"] != "supported" && value["status"] != "not-supported") {
			return fail("client_token_binding")
		}
		for key, field := range value {
			switch key {
			case "status":
			case "id":
				if _, ok := field.(string); !ok {
					return fail("client_token_binding")
				}
			default:
				return fail("client_token_binding")
			}
		}
	}
	return nil
}
