package session

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// Contention proves entry locking, and clock/audit pauses prove NewBootstrap
// and ClearKill retain it. OnEnd only appends to a slice, so it has no pause
// seam inside its critical section. Pin the deferred unlock for these three
// small methods as well, so Lock(); Unlock(); work cannot survive by scheduling.
func TestControlMethodsKeepUnlockDeferred(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "session.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"NewBootstrap", "ClearKill", "OnEnd"} {
		t.Run(method, func(t *testing.T) {
			var fn *ast.FuncDecl
			for _, declaration := range file.Decls {
				candidate, ok := declaration.(*ast.FuncDecl)
				if ok && candidate.Name.Name == method && candidate.Recv != nil && len(candidate.Recv.List) == 1 {
					receiver, ok := candidate.Recv.List[0].Type.(*ast.StarExpr)
					if ok && named(receiver.X, "Table") {
						fn = candidate
					}
				}
			}
			if fn == nil || len(fn.Recv.List[0].Names) != 1 {
				t.Fatal("table control method missing")
			}
			receiver := fn.Recv.List[0].Names[0]
			isMutexCall := func(expr ast.Expr, method string) bool {
				call, ok := expr.(*ast.CallExpr)
				if !ok || len(call.Args) != 0 {
					return false
				}
				selector, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || selector.Sel.Name != method {
					return false
				}
				mutex, ok := selector.X.(*ast.SelectorExpr)
				return ok && mutex.Sel.Name == "mu" && sameObject(mutex.X, receiver)
			}
			locks, unlocks := 0, 0
			for i, stmt := range fn.Body.List {
				if expr, ok := stmt.(*ast.ExprStmt); ok {
					if isMutexCall(expr.X, "Unlock") {
						t.Error("control method unlocks before returning")
					}
					if isMutexCall(expr.X, "Lock") {
						locks++
						if i+1 >= len(fn.Body.List) {
							t.Fatal("lock has no deferred release")
						}
						next, ok := fn.Body.List[i+1].(*ast.DeferStmt)
						if !ok || !isMutexCall(next.Call, "Unlock") {
							t.Error("lock must immediately defer its release")
						}
					}
				}
				if deferred, ok := stmt.(*ast.DeferStmt); ok && isMutexCall(deferred.Call, "Unlock") {
					unlocks++
				}
			}
			if locks != 1 || unlocks != 1 {
				t.Fatalf("locks=%d deferred unlocks=%d; want one each", locks, unlocks)
			}
		})
	}
}
