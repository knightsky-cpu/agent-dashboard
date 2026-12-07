package session

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

// Behavioural pauses prove serial outcomes. This complementary rule rejects
// instantaneous windows and state reads before Lock without a race detector.
// Locked helpers inherit ownership from their checked callers; finish is the
// sole release helper and may only read receiver state before its release.
func TestControlMethodsKeepUnlockDeferred(t *testing.T) {
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	seen := make(map[string]bool)
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, declaration := range file.Decls {
			fn, ok := declaration.(*ast.FuncDecl)
			if !ok || fn.Recv == nil || len(fn.Recv.List) != 1 {
				continue
			}
			pointer, ok := fn.Recv.List[0].Type.(*ast.StarExpr)
			if !ok || !named(pointer.X, "Table") {
				continue
			}
			if len(fn.Recv.List[0].Names) != 1 {
				t.Fatal("Table receiver must be named")
			}
			seen[fn.Name.Name] = true
			t.Run(fn.Name.Name, func(t *testing.T) {
				inherited := false
				switch fn.Name.Name {
				case "tokenLocked", "recordLocked", "endLocked", "validLocked", "armLocked", "dropTicketLocked", "dropBootstrapLocked", "finish":
					inherited = true
				}
				checkTableCriticalSection(t, fn.Body, fn.Recv.List[0].Names[0], inherited, fn.Name.Name == "finish")
			})
		}
	}
	for _, method := range []string{"Create", "Allowed", "Touch", "Get", "OnEnd", "Rotate", "Revoke", "RevokeDevice", "Kill", "ClearKill", "MintTicket", "UseTicket", "NewBootstrap", "UseBootstrap", "finish"} {
		if !seen[method] {
			t.Errorf("Table method %s missing", method)
		}
	}
}

func receiverMutexCall(expr ast.Expr, receiver *ast.Ident, method string) bool {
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
func receiverFinishCall(expr ast.Expr, receiver *ast.Ident) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok || len(call.Args) != 1 {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	return ok && sel.Sel.Name == "finish" && sameObject(sel.X, receiver)
}
func checkTableCriticalSection(t *testing.T, body *ast.BlockStmt, receiver *ast.Ident, inherited, finish bool) {
	t.Helper()
	var lock, release token.Pos
	deferred := make(map[*ast.CallExpr]bool)
	locks, releases := 0, 0
	// Only an unconditional top-level acquisition can dominate all state
	// accesses. A Lock hidden in an if or closure cannot establish ownership.
	for _, stmt := range body.List {
		if expr, ok := stmt.(*ast.ExprStmt); ok && receiverMutexCall(expr.X, receiver, "Lock") {
			lock = expr.Pos()
		}
		if d, ok := stmt.(*ast.DeferStmt); ok && (receiverMutexCall(d.Call, receiver, "Unlock") || receiverFinishCall(d.Call, receiver)) {
			deferred[d.Call] = true
			if lock == token.NoPos {
				t.Error("release deferred before acquisition")
			}
		}
		if expr, ok := stmt.(*ast.ExprStmt); finish && ok && receiverMutexCall(expr.X, receiver, "Unlock") {
			release = expr.Pos()
		}
	}
	ast.Inspect(body, func(n ast.Node) bool {
		if closure, ok := n.(*ast.FuncLit); ok {
			// Timer closures run later, so cannot inherit their enclosing lock.
			checkTableCriticalSection(t, closure.Body, receiver, false, false)
			return false
		}
		if call, ok := n.(*ast.CallExpr); ok {
			switch {
			case receiverMutexCall(call, receiver, "Lock"):
				locks++
				if call.Pos() != lock {
					t.Error("acquisition must be unconditional and unique")
				}
			case receiverMutexCall(call, receiver, "Unlock"), receiverFinishCall(call, receiver):
				releases++
				if !deferred[call] && !(finish && call.Pos() == release) {
					t.Error("unlock window before end of critical section")
				}
			}
		}
		if sel, ok := n.(*ast.SelectorExpr); ok && sameObject(sel.X, receiver) && sel.Sel.Name != "mu" {
			if !inherited && (lock == token.NoPos || sel.Pos() < lock) {
				t.Error("Table state or helper used before Lock")
			}
			if finish && release != token.NoPos && sel.Pos() > release {
				t.Error("finish reads Table after releasing ownership")
			}
		}
		return true
	})
	if inherited {
		want := 0
		if finish {
			want = 1
		}
		if locks != 0 || releases != want || (finish && release == token.NoPos) {
			t.Error("locked helper changes ownership unexpectedly")
		}
	} else if locks != 1 || releases != 1 || len(deferred) != 1 {
		t.Errorf("critical section needs one Lock and one deferred release; locks=%d releases=%d", locks, releases)
	}
}
