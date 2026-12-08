package webauthn

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"strconv"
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
	zeros := make([]byte, 16)
	requireCode(t, v.clientData(zeros, clientChange(base, "challenge", strings.Repeat("A", 21)+"B"), "webauthn.create"), "client_challenge")
	if e := v.clientData(zeros, clientChange(base, "challenge", strings.Repeat("A", 22)), "webauthn.create"); e != nil {
		t.Fatal(e)
	}
	requireCode(t, v.clientData(nil, clientChange(base, "challenge", ""), "webauthn.create"), "client_challenge")
	requireCode(t, v.clientData(append(append([]byte{}, testChallenge...), 0), base, "webauthn.create"), "client_challenge")
}
func clientChangeRaw(b []byte, field string) []byte {
	return []byte(strings.TrimSuffix(string(b), "}") + "," + field + "}")
}
func TestExpectedChallengeMinimum(t *testing.T) {
	v := verifier(t)
	for _, n := range []int{0, 1, 15, 16, 17} {
		challenge := bytes.Repeat([]byte{0x35}, n)
		for _, kind := range []string{"webauthn.create", "webauthn.get"} {
			cd := clientChange(clientJSON(kind), "challenge", base64.RawURLEncoding.EncodeToString(challenge))
			err := v.clientData(challenge, cd, kind)
			if n < 16 {
				requireCode(t, err, "client_challenge")
				// An invalid JSON body must not be examined before this guard.
				requireCode(t, v.clientData(challenge, nil, kind), "client_challenge")
			} else if err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestTokenBindingShape(t *testing.T) {
	v := verifier(t)
	for _, kind := range []string{"webauthn.create", "webauthn.get"} {
		base := clientJSON(kind)
		for _, status := range []string{"supported", "not-supported"} {
			if err := v.clientData(testChallenge, clientChange(base, "tokenBinding", map[string]any{"status": status}), kind); err != nil {
				t.Fatal(err)
			}
		}
		for _, binding := range []any{nil, true, 1, "supported", []any{}, map[string]any{}, map[string]any{"status": nil}, map[string]any{"status": 1}, map[string]any{"status": ""}, map[string]any{"status": "present"}, map[string]any{"status": "unknown"}} {
			requireCode(t, v.clientData(testChallenge, clientChange(base, "tokenBinding", binding), kind), "client_token_binding")
		}
	}
}

// Only the default seam body is structural; clientData routing is tested by
// recording calls and forcing results independently of the challenge bytes.
func TestChallengeEqualDefault(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "client.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	subtleName := ""
	for _, imp := range f.Imports {
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			t.Fatal(err)
		}
		if path == "crypto/subtle" {
			subtleName = "subtle"
			if imp.Name != nil {
				subtleName = imp.Name.Name
			}
		}
	}
	if subtleName == "" || subtleName == "_" || subtleName == "." {
		t.Fatal("missing named crypto/subtle import")
	}
	for _, decl := range f.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.VAR {
			continue
		}
		for _, spec := range gen.Specs {
			value := spec.(*ast.ValueSpec)
			if len(value.Names) != 1 || value.Names[0].Name != "challengeEqual" {
				continue
			}
			if len(value.Values) != 1 {
				t.Fatal("missing challengeEqual default")
			}
			var body bytes.Buffer
			if err := format.Node(&body, token.NewFileSet(), value.Values[0]); err != nil {
				t.Fatal(err)
			}
			want := "func(a, b []byte) bool {\n\treturn " + subtleName + ".ConstantTimeCompare(a, b) == 1\n}"
			if body.String() != want {
				t.Fatalf("challengeEqual must default to crypto/subtle.ConstantTimeCompare: %s", body.String())
			}
			return
		}
	}
	t.Fatal("missing challengeEqual seam")
}

func TestClientStringUTF8(t *testing.T) {
	cd := clientChangeRaw(clientJSON("webauthn.create"), "\"ignored\":\""+string([]byte{0xff})+"\"")
	requireCode(t, verifier(t).clientData(testChallenge, cd, "webauthn.create"), "client_utf8")
}

func TestClientIgnoredLargeNumber(t *testing.T) {
	cd := clientChangeRaw(clientJSON("webauthn.create"), `"ignored":1e400`)
	if err := verifier(t).clientData(testChallenge, cd, "webauthn.create"); err != nil {
		t.Fatal(err)
	}
}

func TestChallengeEqualRecording(t *testing.T) {
	original := challengeEqual
	t.Cleanup(func() { challengeEqual = original })
	v := verifier(t)
	cases := []struct {
		name              string
		decoded, expected []byte
	}{
		{"equal", bytes.Clone(testChallenge), bytes.Clone(testChallenge)},
		{"empty decoded", nil, testChallenge},
		{"short decoded", bytes.Repeat([]byte{0x35}, 15), testChallenge},
		{"minimum decoded", bytes.Repeat([]byte{0x35}, 16), testChallenge},
		{"long decoded", bytes.Repeat([]byte{0x35}, 64), testChallenge},
		{"minimum expected", testChallenge, bytes.Repeat([]byte{0x35}, 16)},
	}
	for _, pos := range []int{0, len(testChallenge) / 2, len(testChallenge) - 1} {
		decoded := bytes.Clone(testChallenge)
		decoded[pos] ^= 1
		cases = append(cases, struct {
			name              string
			decoded, expected []byte
		}{"different byte " + strconv.Itoa(pos), decoded, testChallenge})
	}
	for _, kind := range []string{"webauthn.create", "webauthn.get"} {
		for _, c := range cases {
			for _, result := range []bool{false, true} {
				t.Run(kind+"/"+c.name+"/result="+strconv.FormatBool(result), func(t *testing.T) {
					calls := 0
					challengeEqual = func(a, b []byte) bool {
						calls++
						if !bytes.Equal(a, c.decoded) || !bytes.Equal(b, c.expected) {
							t.Error("comparison arguments must be (decoded, expected)")
						}
						return result
					}
					cd := clientChange(clientJSON(kind), "challenge", base64.RawURLEncoding.EncodeToString(c.decoded))
					err := v.clientData(c.expected, cd, kind)
					if calls != 1 {
						t.Errorf("comparison calls: want 1, got %d", calls)
					}
					if result {
						if err != nil {
							t.Fatal(err)
						}
					} else {
						requireCode(t, err, "client_challenge")
					}
				})
			}
		}
	}
}

func TestTokenBindingKeys(t *testing.T) {
	v := verifier(t)
	stored := storedCredential(t)
	_, ao := validRegistration()
	ad := authHeader(5, 8)
	for _, kind := range []string{"webauthn.create", "webauthn.get"} {
		for _, status := range []string{"supported", "not-supported"} {
			for _, id := range []string{"", "invented-id"} {
				cd := clientChange(clientJSON(kind), "tokenBinding", map[string]any{"status": status, "id": id})
				if kind == "webauthn.create" {
					if _, err := v.VerifyRegistration(testChallenge, cd, ao); err != nil {
						t.Fatal(err)
					}
				} else {
					if _, err := v.VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, sign(ad, cd, false)); err != nil {
						t.Fatal(err)
					}
				}
			}
			bindings := []map[string]any{
				{"status": status, "extra": "invented"},
				{"status": status, "id": "invented-id", "extra": nil},
				{"status": status, "other": true, "extra": false},
			}
			for _, id := range []any{nil, false, 123, []any{}, map[string]any{}} {
				bindings = append(bindings, map[string]any{"status": status, "id": id})
			}
			for i, binding := range bindings {
				t.Run(kind+"/"+status+"/refuse="+strconv.Itoa(i), func(t *testing.T) {
					cd := clientChange(clientJSON(kind), "tokenBinding", binding)
					var err error
					if kind == "webauthn.create" {
						_, err = v.VerifyRegistration(testChallenge, cd, ao)
					} else {
						_, err = v.VerifyAssertion(testChallenge, stored, stored.ID, cd, ad, sign(ad, cd, false))
					}
					requireCode(t, err, "client_token_binding")
				})
			}
		}
	}
}

func TestExpectedChallengeGuardFirst(t *testing.T) {
	v := verifier(t)
	stored := storedCredential(t)
	_, ao := validRegistration()
	ad := authHeader(5, 8)
	for _, n := range []int{0, 1, 15} {
		short := bytes.Repeat([]byte{0x35}, n)
		for _, body := range [][]byte{bytes.Repeat([]byte(" "), 4097), {0xff}} {
			_, err := v.VerifyRegistration(short, body, ao)
			requireCode(t, err, "client_challenge")
			_, err = v.VerifyAssertion(short, stored, stored.ID, body, ad, sign(ad, body, false))
			requireCode(t, err, "client_challenge")
		}
	}
}
