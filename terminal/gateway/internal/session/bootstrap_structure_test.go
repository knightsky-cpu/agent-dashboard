package session

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Timing tests cannot prove constant-time comparison. Pin the small trusted
// hashing helper and imports, then follow local AST objects rather than names.
// A new helper shape needs deliberate review; local renames, var declarations,
// swapping symmetric compare arguments and moving files do not weaken the rule.
func TestBootstrapHasNoInputComparisonBeforeConstantTime(t *testing.T) {
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var use, hash *ast.FuncDecl
	var useFile, hashFile *ast.File
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok {
				continue
			}
			switch fn.Name.Name {
			case "UseBootstrap":
				if use != nil {
					t.Fatal("multiple UseBootstrap declarations")
				}
				if fn.Recv == nil || len(fn.Recv.List) != 1 {
					t.Fatal("UseBootstrap must belong to *Table")
				}
				receiver, ok := fn.Recv.List[0].Type.(*ast.StarExpr)
				if !ok || !named(receiver.X, "Table") {
					t.Fatal("UseBootstrap must belong to *Table")
				}
				use, useFile = fn, file
			case "codeDigest":
				hash, hashFile = fn, file
			}
		}
	}
	if use == nil || hash == nil || hash.Recv != nil {
		t.Fatal("bootstrap methods or package hashing function missing")
	}
	pinImport(t, useFile, "subtle", "crypto/subtle")
	pinImport(t, hashFile, "sha256", "crypto/sha256")
	// Ident.Obj points at a local declaration when a package name is shadowed.
	// Include the signature and nested closures, not just the outer block.
	for _, fn := range []*ast.FuncDecl{use, hash} {
		ast.Inspect(fn, func(n ast.Node) bool {
			id, ok := n.(*ast.Ident)
			if ok && (id.Name == "codeDigest" || id.Name == "sha256" || id.Name == "subtle") && id.Obj != nil && id.Obj.Decl != hash {
				t.Errorf("shadowed trusted name %s", id.Name)
			}
			return true
		})
	}
	hashInput := soleParameter(t, hash)
	if len(hash.Body.List) != 2 {
		t.Fatal("codeDigest must only hash and return")
	}
	sum, rhs := declaredValue(t, hash.Body.List[0])
	call, ok := rhs.(*ast.CallExpr)
	if !ok || !packageCall(call, "sha256", "Sum256", 1) {
		t.Fatal("codeDigest must use crypto/sha256.Sum256")
	}
	conversion, ok := call.Args[0].(*ast.CallExpr)
	if !ok || len(conversion.Args) != 1 || !sameObject(conversion.Args[0], hashInput) {
		t.Fatal("hash must read its signature input")
	}
	sliceType, ok := conversion.Fun.(*ast.ArrayType)
	if !ok || sliceType.Len != nil || !named(sliceType.Elt, "byte") {
		t.Fatal("hash input must be []byte(input)")
	}
	ret, ok := hash.Body.List[1].(*ast.ReturnStmt)
	if !ok || len(ret.Results) != 1 || !wholeSliceOf(ret.Results[0], sum) {
		t.Fatal("hash must return its complete digest")
	}

	input := soleParameter(t, use)
	allowed := make(map[*ast.Ident]bool)
	digests := make(map[*ast.Object]bool)
	hashes, comparisons := 0, 0
	// Recognise a hash result's declaration without fixing its local name.
	ast.Inspect(use.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || !named(call.Fun, "codeDigest") || len(call.Args) != 1 || !sameObject(call.Args[0], input) {
			return true
		}
		id := call.Args[0].(*ast.Ident)
		allowed[id] = true
		hashes++
		return true
	})
	for _, stmt := range use.Body.List {
		var lhs *ast.Ident
		var rhs ast.Expr
		switch s := stmt.(type) {
		case *ast.AssignStmt:
			if s.Tok == token.DEFINE && len(s.Lhs) == 1 && len(s.Rhs) == 1 {
				lhs, _ = s.Lhs[0].(*ast.Ident)
				rhs = s.Rhs[0]
			}
		case *ast.DeclStmt:
			if d, ok := s.Decl.(*ast.GenDecl); ok && d.Tok == token.VAR && len(d.Specs) == 1 {
				v := d.Specs[0].(*ast.ValueSpec)
				if len(v.Names) == 1 && len(v.Values) == 1 {
					lhs, rhs = v.Names[0], v.Values[0]
				}
			}
		}
		call, ok := rhs.(*ast.CallExpr)
		if lhs != nil && ok && named(call.Fun, "codeDigest") && len(call.Args) == 1 && sameObject(call.Args[0], input) {
			digests[lhs.Obj] = true
			allowed[lhs] = true
		}
	}
	ast.Inspect(use.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || !packageCall(call, "subtle", "ConstantTimeCompare", 2) {
			return true
		}
		// The other operand must be the stored bootstrap digest, not an
		// arbitrary same-length value. Accept either symmetric argument order.
		for i, arg := range call.Args {
			supplied := false
			if id, ok := arg.(*ast.Ident); ok && digests[id.Obj] {
				supplied = true
			}
			if c, ok := arg.(*ast.CallExpr); ok && named(c.Fun, "codeDigest") && len(c.Args) == 1 && sameObject(c.Args[0], input) {
				supplied = true
			}
			if supplied && storedBootstrapDigest(call.Args[1-i], use) {
				if id, ok := arg.(*ast.Ident); ok {
					allowed[id] = true
				}
				comparisons++
			} else if supplied {
				t.Error("input digest compared against something other than stored bootstrap digest")
			}
		}
		return true
	})
	if hashes != 1 || comparisons != 1 {
		t.Fatalf("hashes=%d constant-time comparisons=%d", hashes, comparisons)
	}
	ast.Inspect(use.Body, func(n ast.Node) bool {
		id, ok := n.(*ast.Ident)
		if ok && (id.Obj == input.Obj || digests[id.Obj]) && !allowed[id] {
			t.Error("input used outside hashing or constant-time comparison")
		}
		return true
	})
}

func named(expr ast.Expr, name string) bool {
	id, ok := expr.(*ast.Ident)
	return ok && id.Name == name
}
func sameObject(expr ast.Expr, want *ast.Ident) bool {
	id, ok := expr.(*ast.Ident)
	return ok && want.Obj != nil && id.Obj == want.Obj
}
func wholeSliceOf(expr ast.Expr, want *ast.Ident) bool {
	s, ok := expr.(*ast.SliceExpr)
	return ok && s.Low == nil && s.High == nil && s.Max == nil && sameObject(s.X, want)
}
func packageCall(call *ast.CallExpr, pkg, method string, args int) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	return ok && named(sel.X, pkg) && sel.Sel.Name == method && len(call.Args) == args
}
func pinImport(t *testing.T, file *ast.File, name, path string) {
	t.Helper()
	for _, spec := range file.Imports {
		p, err := strconv.Unquote(spec.Path.Value)
		if err == nil && p == path && (spec.Name == nil || spec.Name.Name == name) {
			return
		}
	}
	t.Fatalf("%s must import %s", name, path)
}
func soleParameter(t *testing.T, fn *ast.FuncDecl) *ast.Ident {
	t.Helper()
	if len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) != 1 {
		t.Fatal("expected a single bootstrap input")
	}
	return fn.Type.Params.List[0].Names[0]
}
func declaredValue(t *testing.T, stmt ast.Stmt) (*ast.Ident, ast.Expr) {
	t.Helper()
	if s, ok := stmt.(*ast.AssignStmt); ok && s.Tok == token.DEFINE && len(s.Lhs) == 1 && len(s.Rhs) == 1 {
		if id, ok := s.Lhs[0].(*ast.Ident); ok {
			return id, s.Rhs[0]
		}
	}
	t.Fatal("expected a hash declaration")
	return nil, nil
}
func storedBootstrapDigest(expr ast.Expr, use *ast.FuncDecl) bool {
	slice, ok := expr.(*ast.SliceExpr)
	if !ok || slice.Low != nil || slice.High != nil || slice.Max != nil {
		return false
	}
	field, ok := slice.X.(*ast.SelectorExpr)
	if !ok || field.Sel.Name != "digest" {
		return false
	}
	var source ast.Expr = field.X
	if local, ok := source.(*ast.Ident); ok && local.Obj != nil {
		// The initializer alone does not establish provenance if any path
		// can replace the alias later, including a nested or dead branch.
		reassigned := false
		ast.Inspect(use.Body, func(n ast.Node) bool {
			if assignment, ok := n.(*ast.AssignStmt); ok && assignment != local.Obj.Decl {
				for _, lhs := range assignment.Lhs {
					if sameObject(lhs, local) {
						reassigned = true
					}
				}
			}
			if loop, ok := n.(*ast.RangeStmt); ok && (sameObject(loop.Key, local) || sameObject(loop.Value, local)) {
				reassigned = true
			}
			if address, ok := n.(*ast.UnaryExpr); ok && address.Op == token.AND && sameObject(address.X, local) {
				reassigned = true
			}
			return true
		})
		if reassigned {
			return false
		}
		switch declaration := local.Obj.Decl.(type) {
		case *ast.AssignStmt:
			if len(declaration.Rhs) != 1 {
				return false
			}
			source = declaration.Rhs[0]
		case *ast.ValueSpec:
			if len(declaration.Names) != 1 || len(declaration.Values) != 1 {
				return false
			}
			source = declaration.Values[0]
		default:
			return false
		}
	}
	stored, ok := source.(*ast.SelectorExpr)
	if !ok || stored.Sel.Name != "bootstrap" || use.Recv == nil {
		return false
	}
	// State provenance now starts at the literal with callback parameter.
	parents := stateNodeParents(use.Body)
	found := false
	ast.Inspect(use.Body, func(n ast.Node) bool {
		literal, ok := n.(*ast.FuncLit)
		if !ok || !withLiteral(literal, parents) || len(literal.Type.Params.List) != 1 {
			return true
		}
		call := parents[literal].(*ast.CallExpr)
		selector, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || !sameObject(selector.X, use.Recv.List[0].Names[0]) {
			return true
		}
		parameter := literal.Type.Params.List[0]
		pointer, ok := parameter.Type.(*ast.StarExpr)
		if !ok || !named(pointer.X, "tableState") {
			return true
		}
		if len(parameter.Names) == 1 && sameObject(stored.X, parameter.Names[0]) {
			found = true
		}
		return true
	})
	return found
}

// Alias provenance is lost on range writes and address-taking as well as '='.
// Reject taking its address rather than trying to follow arbitrary pointers.
func TestStoredDigestAliasProvenance(t *testing.T) {
	for _, tc := range []struct {
		name, setup, operand string
		valid                bool
	}{
		{"local", `code := s.bootstrap;`, `code.digest[:]`, true},
		{"var", `var code = s.bootstrap;`, `code.digest[:]`, true},
		{"renamed", `stored := s.bootstrap;`, `stored.digest[:]`, true},
		{"direct", ``, `s.bootstrap.digest[:]`, true},
		{"assignment", `code := s.bootstrap; code = &bootstrap{};`, `code.digest[:]`, false},
		{"range", `code := s.bootstrap; for _, code = range []*bootstrap{{}} {};`, `code.digest[:]`, false},
		{"pointer-write", `code := s.bootstrap; p := &code; *p = &bootstrap{};`, `code.digest[:]`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file, err := parser.ParseFile(token.NewFileSet(), "fixture.go", "package session; func (t *Table) UseBootstrap(value string) bool { t.with(func(s *tableState){"+tc.setup+"; _ = subtle.ConstantTimeCompare("+tc.operand+", codeDigest(value)) == 1 }); return false}", 0)
			if err != nil {
				t.Fatal(err)
			}
			fn := file.Decls[0].(*ast.FuncDecl)
			var operand ast.Expr
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok && packageCall(call, "subtle", "ConstantTimeCompare", 2) {
					operand = call.Args[0]
				}
				return true
			})
			if storedBootstrapDigest(operand, fn) != tc.valid {
				t.Fatalf("alias provenance valid=%v want=%v", !tc.valid, tc.valid)
			}
		})
	}
}

func TestStoredDigestUsesOwnTableState(t *testing.T) {
	for _, tc := range []struct {
		name, receiver, parameter string
		valid                     bool
	}{
		{"own", "t", "*tableState", true},
		{"other-table", "other", "*tableState", false},
		{"wrong-state-type", "t", "*otherState", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source := `package session;func(t *Table) UseBootstrap(value string)bool{var other *Table;` + tc.receiver + `.with(func(s ` + tc.parameter + `){_=subtle.ConstantTimeCompare(s.bootstrap.digest[:],codeDigest(value))});return false}`
			file, err := parser.ParseFile(token.NewFileSet(), "fixture.go", source, 0)
			if err != nil {
				t.Fatal(err)
			}
			use := file.Decls[0].(*ast.FuncDecl)
			var operand ast.Expr
			ast.Inspect(use, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok && packageCall(call, "subtle", "ConstantTimeCompare", 2) {
					operand = call.Args[0]
				}
				return true
			})
			if storedBootstrapDigest(operand, use) != tc.valid {
				t.Fatalf("stored digest provenance valid=%v want=%v", !tc.valid, tc.valid)
			}
		})
	}
}
