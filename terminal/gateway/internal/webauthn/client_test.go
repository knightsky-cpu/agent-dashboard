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

// Pin every use of the decoded challenge, rather than merely finding a call
// somewhere in the file. A preliminary equality/length check or an alias would
// introduce another use and must fail this test.
func TestChallengeConstantTime(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "client.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var decode *ast.AssignStmt
	ast.Inspect(f, func(n ast.Node) bool {
		a, ok := n.(*ast.AssignStmt)
		if !ok || len(a.Rhs) != 1 {
			return true
		}
		c, ok := a.Rhs[0].(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := c.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "DecodeString" {
			decode = a
		}
		return true
	})
	if decode == nil {
		t.Fatal("missing challenge decoding")
	}
	decoded, ok := decode.Lhs[0].(*ast.Ident)
	if !ok {
		t.Fatal("decoded challenge must be a local")
	}
	allowed := map[*ast.Ident]bool{decoded: true}
	compares := 0
	var comparison *ast.CallExpr
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		pkg, ok := sel.X.(*ast.Ident)
		constant := ok && pkg.Name == "subtle" && sel.Sel.Name == "ConstantTimeCompare"
		canonical := false
		if encoding, ok := sel.X.(*ast.SelectorExpr); ok {
			pkg, ok := encoding.X.(*ast.Ident)
			canonical = ok && pkg.Name == "base64" && encoding.Sel.Name == "RawURLEncoding" && sel.Sel.Name == "EncodeToString"
		}
		if constant {
			compares++
			comparison = call
			if len(call.Args) != 2 {
				t.Error("constant-time comparison must take decoded and expected challenge")
			} else {
				left, lok := call.Args[0].(*ast.Ident)
				right, rok := call.Args[1].(*ast.Ident)
				if !lok || left.Obj != decoded.Obj || !rok || right.Name != "challenge" {
					t.Error("constant-time comparison must take decoded and expected challenge")
				}
			}
		}
		if constant || canonical {
			for _, arg := range call.Args {
				if id, ok := arg.(*ast.Ident); ok && id.Obj == decoded.Obj {
					allowed[id] = true
				}
			}
		}
		return true
	})
	ast.Inspect(f, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok && id.Obj == decoded.Obj && !allowed[id] {
			t.Error("decoded challenge used outside canonical encoding and constant-time comparison")
		}
		return true
	})
	if compares != 1 {
		t.Fatalf("want exactly one constant-time comparison, got %d", compares)
	}
	guarded := false
	ast.Inspect(f, func(n ast.Node) bool {
		guard, ok := n.(*ast.IfStmt)
		if !ok {
			return true
		}
		condition, ok := guard.Cond.(*ast.BinaryExpr)
		if !ok || condition.Op != token.NEQ || condition.X != comparison {
			return true
		}
		one, ok := condition.Y.(*ast.BasicLit)
		if !ok || one.Kind != token.INT || one.Value != "1" || len(guard.Body.List) != 1 {
			return true
		}
		ret, ok := guard.Body.List[0].(*ast.ReturnStmt)
		if !ok || len(ret.Results) != 1 {
			return true
		}
		refusal, ok := ret.Results[0].(*ast.CallExpr)
		if !ok || len(refusal.Args) != 1 {
			return true
		}
		name, nok := refusal.Fun.(*ast.Ident)
		code, cok := refusal.Args[0].(*ast.BasicLit)
		guarded = nok && name.Name == "fail" && cok && code.Value == `"client_challenge"`
		return true
	})
	if !guarded {
		t.Error("constant-time comparison must directly guard challenge refusal")
	}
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
