package session

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

// Pin one small lock owner rather than reconstructing every operation's flow.
// State receivers and literal with callbacks are the only state bindings.
func TestTableStateHasSingleLockedEntry(t *testing.T) {
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var files []*ast.File
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	for _, problem := range stateStructureProblems(files) {
		t.Error(problem)
	}
}

func stateStructureProblems(files []*ast.File) []string {
	var problems []string
	reject := func(message string) { problems = append(problems, message) }
	var with *ast.FuncDecl
	methods := make(map[string]bool)
	for _, file := range files {
		for _, declaration := range file.Decls {
			fn, ok := declaration.(*ast.FuncDecl)
			if !ok {
				continue
			}
			if receiverType(fn, "Table") && fn.Name.Name == "with" {
				with = fn
			}
			if receiverType(fn, "tableState") {
				methods[fn.Name.Name] = true
			}
		}
	}
	if with == nil || !lockedEntryShape(with) {
		reject("with must only Lock, defer Unlock, and invoke fn with state")
	}
	for _, file := range files {
		parents := stateNodeParents(file)
		ast.Inspect(file, func(n ast.Node) bool {
			if spec, ok := n.(*ast.TypeSpec); ok && spec.Name.Name == "Table" {
				shape, ok := spec.Type.(*ast.StructType)
				if !ok {
					reject("Table must be a struct")
					return true
				}
				fields := make(map[string]bool)
				for _, field := range shape.Fields.List {
					for _, name := range field.Names {
						fields[name.Name] = true
					}
				}
				if len(fields) != 3 || !fields["mu"] || !fields["state"] || !fields["config"] {
					reject("Table must contain only mu, state and immutable config")
				}
			}
			if fn, ok := n.(*ast.FuncDecl); ok && receiverType(fn, "tableState") {
				checkStateBinding(fn.Recv.List[0].Names[0], fn.Body, methods, reject)
			}
			if literal, ok := n.(*ast.FuncLit); ok && withLiteral(literal, parents) {
				params := literal.Type.Params.List
				if len(params) != 1 || len(params[0].Names) != 1 {
					reject("with needs one named state parameter")
					return true
				}
				pointer, ok := params[0].Type.(*ast.StarExpr)
				if !ok || !named(pointer.X, "tableState") {
					reject("with must receive *tableState")
					return true
				}
				checkStateBinding(params[0].Names[0], literal.Body, methods, reject)
			}
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if sel.Sel.Name == "mu" || sel.Sel.Name == "state" {
					owner := parents[sel]
					for owner != nil {
						if _, ok := owner.(*ast.FuncDecl); ok {
							break
						}
						owner = parents[owner]
					}
					if owner != with {
						reject("mutex and state field access belong only to with")
					}
				}
				if sel.Sel.Name == "with" {
					call, ok := parents[sel].(*ast.CallExpr)
					if !ok || call.Fun != sel || len(call.Args) != 1 {
						reject("with requires a direct literal callback")
						return true
					}
					if _, ok := call.Args[0].(*ast.FuncLit); !ok {
						reject("with requires a direct literal callback")
					}
				}
			}
			return true
		})
	}
	return problems
}

func receiverType(fn *ast.FuncDecl, name string) bool {
	if fn.Recv == nil || len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 {
		return false
	}
	pointer, ok := fn.Recv.List[0].Type.(*ast.StarExpr)
	return ok && named(pointer.X, name)
}

func lockedEntryShape(fn *ast.FuncDecl) bool {
	if len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) != 1 || len(fn.Body.List) != 3 {
		return false
	}
	receiver := fn.Recv.List[0].Names[0]
	lock, ok := fn.Body.List[0].(*ast.ExprStmt)
	if !ok || !receiverMutexCall(lock.X, receiver, "Lock") {
		return false
	}
	unlock, ok := fn.Body.List[1].(*ast.DeferStmt)
	if !ok || !receiverMutexCall(unlock.Call, receiver, "Unlock") {
		return false
	}
	run, ok := fn.Body.List[2].(*ast.ExprStmt)
	if !ok {
		return false
	}
	call, ok := run.X.(*ast.CallExpr)
	if !ok || !sameObject(call.Fun, fn.Type.Params.List[0].Names[0]) || len(call.Args) != 1 {
		return false
	}
	state, ok := call.Args[0].(*ast.SelectorExpr)
	return ok && state.Sel.Name == "state" && sameObject(state.X, receiver)
}

func withLiteral(literal *ast.FuncLit, parents map[ast.Node]ast.Node) bool {
	call, ok := parents[literal].(*ast.CallExpr)
	if !ok || len(call.Args) != 1 || call.Args[0] != literal {
		return false
	}
	selector, ok := call.Fun.(*ast.SelectorExpr)
	return ok && selector.Sel.Name == "with"
}

func checkStateBinding(binding *ast.Ident, body *ast.BlockStmt, methods map[string]bool, reject func(string)) {
	parents := stateNodeParents(body)
	ast.Inspect(body, func(n ast.Node) bool {
		if _, ok := n.(*ast.GoStmt); ok {
			reject("no goroutine in state callback or state helper")
		}
		id, ok := n.(*ast.Ident)
		if !ok || !sameObject(id, binding) {
			return true
		}
		selector, ok := parents[id].(*ast.SelectorExpr)
		if !ok || selector.X != id {
			reject("state pointer may only be used through a direct selector")
			return true
		}
		if methods[selector.Sel.Name] {
			call, ok := parents[selector].(*ast.CallExpr)
			if !ok || call.Fun != selector {
				reject("state method value would retain state")
			}
		}
		for parent := parents[id]; parent != nil; parent = parents[parent] {
			if _, ok := parent.(*ast.FuncLit); ok {
				reject("nested closure captures state")
				break
			}
		}
		return true
	})
}

func stateNodeParents(root ast.Node) map[ast.Node]ast.Node {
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
