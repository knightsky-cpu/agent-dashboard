package device

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"strings"
	"testing"
)

// State and mutex access outside with, or splitting with, would defeat the
// registry/session lock order. Audit and pure crypto methods need no lock.
func TestRegistryStateHasOneLockOwner(t *testing.T) {
	fset := token.NewFileSet()
	pkgs, e := parser.ParseDir(fset, ".", func(info fs.FileInfo) bool { return !strings.HasSuffix(info.Name(), "_test.go") }, 0)
	if e != nil {
		t.Fatal(e)
	}
	owners := 0
	for _, pkg := range pkgs {
		for _, file := range pkg.Files {
			for _, decl := range file.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				isWith := fn.Name.Name == "with" && fn.Recv != nil
				if isWith {
					owners++
					if len(fn.Body.List) != 3 {
						t.Error("with must be lock, deferred unlock, synchronous borrow")
					}
					if len(fn.Body.List) == 3 {
						first, ok := fn.Body.List[0].(*ast.ExprStmt)
						if !ok || !callName(first.X, "Lock") {
							t.Error("with does not lock first")
						}
						deferCall, ok := fn.Body.List[1].(*ast.DeferStmt)
						if !ok || !callName(deferCall.Call, "Unlock") {
							t.Error("with does not defer unlock")
						}
						last, ok := fn.Body.List[2].(*ast.ExprStmt)
						if !ok {
							t.Error("with does not invoke borrow")
						} else {
							call, ok := last.X.(*ast.CallExpr)
							if !ok || len(call.Args) != 1 {
								t.Error("with borrow missing")
							}
						}
					}
				}
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					switch x := n.(type) {
					case *ast.SelectorExpr:
						if (x.Sel.Name == "mu" || x.Sel.Name == "state") && !isWith {
							t.Errorf("%s accesses lock/state outside with", fn.Name.Name)
						}
					case *ast.GoStmt:
						t.Errorf("%s starts asynchronous state access", fn.Name.Name)
					}
					return true
				})
			}
		}
	}
	if owners != 1 {
		t.Fatal("expected one with owner", owners)
	}
}
func callName(expr ast.Expr, name string) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	return ok && sel.Sel.Name == name
}
