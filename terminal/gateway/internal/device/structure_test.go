package device

import "go/ast"

// Compare the actual receiver and callback names; callback type aliases and
// moved methods do not change this lock contract (lock, deferred unlock, optional retry, callback).
func registryLockOwnerValid(fn *ast.FuncDecl) bool {
	if len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 || fn.Type.Params == nil || len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) != 1 || (len(fn.Body.List) != 3 && len(fn.Body.List) != 4) {
		return false
	}
	if _, ok := fn.Recv.List[0].Type.(*ast.StarExpr); !ok {
		return false
	}
	receiver, callback := fn.Recv.List[0].Names[0].Name, fn.Type.Params.List[0].Names[0].Name
	field := func(e ast.Expr, name string) bool {
		s, ok := e.(*ast.SelectorExpr)
		if !ok || s.Sel.Name != name {
			return false
		}
		id, ok := s.X.(*ast.Ident)
		return ok && id.Name == receiver
	}
	mutexCall := func(e ast.Expr, name string) bool {
		c, ok := e.(*ast.CallExpr)
		if !ok || len(c.Args) != 0 {
			return false
		}
		s, ok := c.Fun.(*ast.SelectorExpr)
		return ok && s.Sel.Name == name && field(s.X, "mu")
	}
	first, ok := fn.Body.List[0].(*ast.ExprStmt)
	if !ok || !mutexCall(first.X, "Lock") {
		return false
	}
	unlock, ok := fn.Body.List[1].(*ast.DeferStmt)
	if !ok || !mutexCall(unlock.Call, "Unlock") {
		return false
	}
	// DS1: one optional statement between them, exactly recv.state.retry(recv),
	// retries an unsaved state under the lock before the borrow.
	if len(fn.Body.List) == 4 {
		mid, ok := fn.Body.List[2].(*ast.ExprStmt)
		if !ok {
			return false
		}
		c, ok := mid.X.(*ast.CallExpr)
		if !ok || len(c.Args) != 1 {
			return false
		}
		s, ok := c.Fun.(*ast.SelectorExpr)
		if !ok || s.Sel.Name != "retry" || !field(s.X, "state") {
			return false
		}
		if arg, ok := c.Args[0].(*ast.Ident); !ok || arg.Name != receiver {
			return false
		}
	}
	last, ok := fn.Body.List[len(fn.Body.List)-1].(*ast.ExprStmt)
	if !ok {
		return false
	}
	call, ok := last.X.(*ast.CallExpr)
	if !ok || len(call.Args) != 1 || !field(call.Args[0], "state") {
		return false
	}
	id, ok := call.Fun.(*ast.Ident)
	return ok && id.Name == callback
}
