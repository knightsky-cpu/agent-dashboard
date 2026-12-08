package device

import (
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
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

// Compare objects, not receiver or parameter spellings: both the mutex and
// state must belong to this receiver, and the call must target its callback.
func registryLockOwnerValid(fn *ast.FuncDecl, info *types.Info) bool {
	if fn.Recv == nil || len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 || fn.Type.Params == nil || len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) != 1 || len(fn.Body.List) != 3 {
		return false
	}
	receiver := info.Defs[fn.Recv.List[0].Names[0]]
	if _, pointer := types.Unalias(receiver.Type()).(*types.Pointer); !pointer {
		return false
	}
	callback := info.Defs[fn.Type.Params.List[0].Names[0]]
	sig, ok := callback.Type().Underlying().(*types.Signature)
	if !ok || sig.Params().Len() != 1 || sig.Results().Len() != 0 || sig.Variadic() {
		return false
	}
	pointer, ok := types.Unalias(sig.Params().At(0).Type()).(*types.Pointer)
	if !ok || !registryNamed(pointer.Elem(), "device", "registryState") {
		return false
	}
	field := func(expr ast.Expr, name string) bool {
		sel, ok := expr.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != name {
			return false
		}
		id, ok := sel.X.(*ast.Ident)
		return ok && info.Uses[id] == receiver
	}
	mutexCall := func(expr ast.Expr, method string) bool {
		call, ok := expr.(*ast.CallExpr)
		if !ok || len(call.Args) != 0 {
			return false
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		return ok && sel.Sel.Name == method && field(sel.X, "mu")
	}
	first, ok := fn.Body.List[0].(*ast.ExprStmt)
	if !ok || !mutexCall(first.X, "Lock") {
		return false
	}
	unlock, ok := fn.Body.List[1].(*ast.DeferStmt)
	if !ok || !mutexCall(unlock.Call, "Unlock") {
		return false
	}
	last, ok := fn.Body.List[2].(*ast.ExprStmt)
	if !ok {
		return false
	}
	call, ok := last.X.(*ast.CallExpr)
	if !ok || len(call.Args) != 1 || !field(call.Args[0], "state") {
		return false
	}
	id, ok := call.Fun.(*ast.Ident)
	return ok && info.Uses[id] == callback
}
func callName(expr ast.Expr, name string) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	return ok && sel.Sel.Name == name
}
