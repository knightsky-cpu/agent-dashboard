package webauthn

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

var testChallenge = []byte("invented-challenge-32-bytes-value")

func clientJSON(kind string) []byte {
	b, _ := json.Marshal(map[string]any{"type": kind, "challenge": base64.RawURLEncoding.EncodeToString(testChallenge), "origin": "https://alpha.invalid"})
	return b
}
func clientChange(b []byte, key string, value any) []byte {
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	m[key] = value
	b, _ = json.Marshal(m)
	return b
}
func verifier(t testing.TB) *Verifier {
	t.Helper()
	v, e := NewVerifier(Config{"alpha.invalid", "https://alpha.invalid"})
	if e != nil {
		t.Fatal(e)
	}
	return v
}
func requireCode(t testing.TB, err error, code string) {
	t.Helper()
	var e Error
	if !errors.As(err, &e) || e.Code != code || err.Error() != "webauthn: "+code {
		t.Errorf("want %s, got %v", code, err)
	}
}
func TestClientData(t *testing.T) {
	v := verifier(t)
	base := clientJSON("webauthn.create")
	for _, b := range [][]byte{base, clientChange(base, "crossOrigin", false), clientChange(base, "unknown", map[string]any{"array": []any{1, true, nil}}), clientChange(base, "tokenBinding", map[string]any{"status": "supported"}), append(append([]byte{}, base...), bytes.Repeat([]byte(" "), 4096-len(base))...)} {
		if err := v.clientData(testChallenge, b, "webauthn.create"); err != nil {
			t.Fatal(err)
		}
	}
	cases := []struct {
		name string
		b    []byte
		code string
	}{
		{"size", append(append([]byte{}, base...), bytes.Repeat([]byte(" "), 4097-len(base))...), "client_size"},
		{"utf8", append(append([]byte{}, base...), 0xff), "client_utf8"},
		{"syntax", []byte(`{"x":`), "client_json"}, {"array", []byte(`[]`), "client_json"}, {"null", []byte(`null`), "client_json"}, {"scalar", []byte(`1`), "client_json"},
		{"trailing", append(append([]byte{}, base...), []byte(` {}`)...), "client_json"},
		{"duplicate", []byte(`{"x":1,"x":2}`), "client_json"}, {"escaped duplicate", []byte(`{"x":1,"\u0078":2}`), "client_json"},
		{"nested duplicate", clientChangeRaw(base, `"unknown":{"a":[{"x":1,"x":2}]}`), "client_json"},
		{"nested string duplicate", clientChangeRaw(base, `"unknown":{"x":1,"x":"fake"}`), "client_json"},
		{"kind", clientChange(base, "type", "webauthn.get"), "client_type"}, {"missing kind", []byte(`{}`), "client_type"}, {"kind type", clientChange(base, "type", 1), "client_type"},
		{"challenge wrong", clientChange(base, "challenge", "YWJj"), "client_challenge"}, {"challenge type", clientChange(base, "challenge", false), "client_challenge"},
		{"challenge pad", clientChange(base, "challenge", base64.RawURLEncoding.EncodeToString(testChallenge)+"="), "client_challenge"},
		{"challenge newline", clientChange(base, "challenge", base64.RawURLEncoding.EncodeToString(testChallenge)+"\n"), "client_challenge"},
		{"challenge alphabet", clientChange(base, "challenge", "+///"), "client_challenge"},
		{"origin case", clientChange(base, "origin", "https://Alpha.invalid"), "client_origin"}, {"origin slash", clientChange(base, "origin", "https://alpha.invalid/"), "client_origin"},
		{"origin port", clientChange(base, "origin", "https://alpha.invalid:443"), "client_origin"}, {"origin padded port", clientChange(base, "origin", "https://alpha.invalid:0443"), "client_origin"},
		{"origin type", clientChange(base, "origin", nil), "client_origin"},
		{"cross true", clientChange(base, "crossOrigin", true), "client_cross_origin"}, {"cross null", clientChange(base, "crossOrigin", nil), "client_cross_origin"}, {"cross string", clientChange(base, "crossOrigin", "false"), "client_cross_origin"},
		{"top", clientChange(base, "topOrigin", nil), "client_top_origin"}, {"binding", clientChange(base, "tokenBinding", map[string]any{"status": "present"}), "client_token_binding"},
	}
	cases = append(cases, struct {
		name string
		b    []byte
		code string
	}{"missing closing brace", base[:len(base)-1], "client_json"})

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) { requireCode(t, v.clientData(testChallenge, c.b, "webauthn.create"), c.code) })
	}
	// Nonzero unused base64 bits must be refused even when decoding gives the expected bytes.
	requireCode(t, v.clientData([]byte{0}, clientChange(base, "challenge", "AB"), "webauthn.create"), "client_challenge")
	if e := v.clientData([]byte{0}, clientChange(base, "challenge", "AA"), "webauthn.create"); e != nil {
		t.Fatal(e)
	}
	if e := v.clientData(nil, clientChange(base, "challenge", ""), "webauthn.create"); e != nil {
		t.Fatal(e)
	}
	requireCode(t, v.clientData(append(append([]byte{}, testChallenge...), 0), base, "webauthn.create"), "client_challenge")
}
func clientChangeRaw(b []byte, field string) []byte {
	return []byte(strings.TrimSuffix(string(b), "}") + "," + field + "}")
}
func TestChallengeConstantTime(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "client.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	ast.Inspect(f, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
				if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "subtle" && sel.Sel.Name == "ConstantTimeCompare" {
					found = true
				}
			}
		}
		return true
	})
	if !found {
		t.Fatal("challenge comparison must call crypto/subtle.ConstantTimeCompare")
	}
}
