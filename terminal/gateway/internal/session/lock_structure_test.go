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
			if !ok {
				continue
			}
			if fn.Recv == nil {
				for _, receiver := range tableParameters(fn) {
					t.Run(fn.Name.Name, func(t *testing.T) {
						checkTableCriticalSection(t, fn.Body, receiver, false, false)
					})
				}
				continue
			}
			if len(fn.Recv.List) != 1 {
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

type lockReporter interface {
	Helper()
	Error(...any)
	Errorf(string, ...any)
}

// Package helpers taking a Table must obey the same ownership rule as public
// methods. Existing locked helpers are trusted only by their explicit names.
func tableParameters(fn *ast.FuncDecl) []*ast.Ident {
	var result []*ast.Ident
	for _, field := range fn.Type.Params.List {
		pointer, ok := field.Type.(*ast.StarExpr)
		if ok && named(pointer.X, "Table") {
			result = append(result, field.Names...)
		}
	}
	return result
}

func nodeParents(root ast.Node) map[ast.Node]ast.Node {
	parents := make(map[ast.Node]ast.Node)
	var stack []ast.Node
	ast.Inspect(root, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return false
		}
		if len(stack) > 0 {
			parents[n] = stack[len(stack)-1]
		}
		stack = append(stack, n)
		return true
	})
	return parents
}

// Only literals passed directly to the configured asynchronous timer factory
// start a new critical section. A synchronous closure inherits its caller's
// ownership and cannot acquire or release the mutex itself.
func timerCallback(literal *ast.FuncLit, parents map[ast.Node]ast.Node, receiver *ast.Ident) bool {
	call, ok := parents[literal].(*ast.CallExpr)
	if !ok || len(call.Args) != 2 || call.Args[1] != literal {
		return false
	}
	method, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || method.Sel.Name != "AfterFunc" {
		return false
	}
	config, ok := method.X.(*ast.SelectorExpr)
	return ok && config.Sel.Name == "config" && sameObject(config.X, receiver)
}

func deferredRelease(call *ast.CallExpr, receiver *ast.Ident) *ast.CallExpr {
	if receiverMutexCall(call, receiver, "Unlock") || receiverFinishCall(call, receiver) {
		return call
	}
	closure, ok := call.Fun.(*ast.FuncLit)
	if !ok || len(call.Args) != 0 || len(closure.Type.Params.List) != 0 || len(closure.Body.List) != 1 {
		return nil
	}
	expr, ok := closure.Body.List[0].(*ast.ExprStmt)
	if !ok || !receiverMutexCall(expr.X, receiver, "Unlock") {
		return nil
	}
	return expr.X.(*ast.CallExpr)
}

func checkTableCriticalSection(t lockReporter, body *ast.BlockStmt, receiver *ast.Ident, inherited, finish bool) {
	t.Helper()
	var lock, release token.Pos
	deferred := make(map[*ast.CallExpr]bool)
	locks, releases := 0, 0
	parents := nodeParents(body)
	// Forbid goto/labels below, so this unconditional top-level acquisition
	// cannot be bypassed by a forward jump. Nested acquisitions do not count.
	for _, stmt := range body.List {
		if expr, ok := stmt.(*ast.ExprStmt); ok && receiverMutexCall(expr.X, receiver, "Lock") {
			lock = expr.Pos()
		}
		if d, ok := stmt.(*ast.DeferStmt); ok {
			if call := deferredRelease(d.Call, receiver); call != nil {
				deferred[call] = true
				if lock == token.NoPos {
					t.Error("release deferred before acquisition")
				}
			}
		}
		if expr, ok := stmt.(*ast.ExprStmt); finish && ok && receiverMutexCall(expr.X, receiver, "Unlock") {
			release = expr.Pos()
		}
	}
	ast.Inspect(body, func(n ast.Node) bool {
		if closure, ok := n.(*ast.FuncLit); ok && timerCallback(closure, parents, receiver) {
			checkTableCriticalSection(t, closure.Body, receiver, false, false)
			return false
		}
		switch node := n.(type) {
		case *ast.LabeledStmt:
			t.Error("labels can bypass ownership")
		case *ast.BranchStmt:
			if node.Tok == token.GOTO {
				t.Error("goto can bypass ownership")
			}
		case *ast.Ident:
			if sameObject(node, receiver) {
				selector, ok := parents[node].(*ast.SelectorExpr)
				if !ok || selector.X != node {
					t.Error("Table receiver must be used through a direct selector")
				}
			}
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
		if sel, ok := n.(*ast.SelectorExpr); ok && sameObject(sel.X, receiver) {
			if sel.Sel.Name == "mu" {
				method, ok := parents[sel].(*ast.SelectorExpr)
				if !ok || method.X != sel {
					t.Error("mutex reference must be a direct Lock or Unlock call")
					return true
				}
				call, ok := parents[method].(*ast.CallExpr)
				if !ok || call.Fun != method || !(receiverMutexCall(call, receiver, "Lock") || receiverMutexCall(call, receiver, "Unlock")) {
					t.Error("mutex reference must be a direct Lock or Unlock call")
				}
			} else {
				if !inherited && (lock == token.NoPos || sel.Pos() < lock) {
					t.Error("Table state or helper used before Lock")
				}
				if finish && release != token.NoPos && sel.Pos() > release {
					t.Error("finish reads Table after releasing ownership")
				}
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
