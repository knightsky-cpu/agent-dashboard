package device

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"strings"
	"testing"
)

// A check and its commit must be in the same synchronous borrow. This also
// catches call-free unlock/relock windows which the Go mutex fast path can
// conceal from a goroutine contender on a single processor.
func criticalSectionErrors(fn *ast.FuncDecl) []string {
	if fn.Recv == nil || len(fn.Recv.List) != 1 {
		return nil
	}
	star, ok := fn.Recv.List[0].Type.(*ast.StarExpr)
	if !ok {
		return nil
	}
	typ, ok := star.X.(*ast.Ident)
	if !ok || typ.Name != "Registry" {
		return nil
	}
	receiver := fn.Recv.List[0].Names[0].Name
	name := fn.Name.Name
	if name == "with" {
		return nil
	} // The existing owner test checks its shape.
	pure := name == "record" || name == "recordStep" || name == "keyProof"
	want := "active"
	if name == "active" || name == "Kill" || name == "ClearKill" {
		want = "with"
	}
	entries := 0
	var problems []string
	var visit func(ast.Node, int)
	visit = func(node ast.Node, depth int) {
		ast.Inspect(node, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			base, isReceiver := sel.X.(*ast.Ident)
			if isReceiver && base.Name == receiver && (sel.Sel.Name == "active" || sel.Sel.Name == "with") {
				entries++
				if pure || sel.Sel.Name != want || depth != 0 {
					problems = append(problems, "unexpected or nested borrow")
				}
				if len(call.Args) != 1 {
					problems = append(problems, "borrow arity")
					return false
				}
				body, ok := call.Args[0].(*ast.FuncLit)
				if !ok {
					problems = append(problems, "borrow is not an inline synchronous callback")
					return false
				}
				visit(body.Body, depth+1)
				return false
			}
			// Every session call from a ceremony stays under its borrow. The
			// two flag handoffs intentionally call the table outside the lock.
			if sessions, ok := sel.X.(*ast.SelectorExpr); ok && sessions.Sel.Name == "Sessions" {
				if depth != 1 && name != "Kill" && name != "ClearKill" {
					problems = append(problems, "session call outside borrow")
				}
			}
			return true
		})
	}
	visit(fn.Body, 0)
	if !pure && entries != 1 {
		problems = append(problems, fmt.Sprintf("%d borrows, want exactly one", entries))
	}
	if pure && entries != 0 {
		problems = append(problems, "pure method borrows state")
	}
	return problems
}

func TestRegistryCheckAndCommitHaveOneCriticalSection(t *testing.T) {
	pkgs, err := parser.ParseDir(token.NewFileSet(), ".", func(info fs.FileInfo) bool { return !strings.HasSuffix(info.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, pkg := range pkgs {
		for _, file := range pkg.Files {
			for _, decl := range file.Decls {
				if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil {
					for _, problem := range criticalSectionErrors(fn) {
						t.Errorf("%s: %s", fn.Name.Name, problem)
					}
				}
			}
		}
	}
}

func TestCriticalSectionCheckerRejectsSplitAndEscapedSessionCalls(t *testing.T) {
	for _, body := range []string{
		`r.active(func(s *registryState) error { return nil }); r.with(func(s *registryState) {})`,
		`r.active(func(s *registryState) error { return nil }); r.active(func(s *registryState) error { return nil })`,
		`r.active(func(s *registryState) error { return nil }); r.config.Sessions.Rotate(id, reason)`,
		`r.active(func(s *registryState) error { r.with(func(s *registryState) {}); return nil })`,
		`r.with(func(s *registryState) {})`,
	} {
		file, err := parser.ParseFile(token.NewFileSet(), "fixture.go", "package device; func (r *Registry) StepUp() {"+body+"}", 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(criticalSectionErrors(file.Decls[0].(*ast.FuncDecl))) == 0 {
			t.Fatal("checker accepted broken check/commit", body)
		}
	}
}
