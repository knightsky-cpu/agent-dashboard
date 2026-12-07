package session

import (
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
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
	fset := token.NewFileSet()
	var files []*ast.File
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	for _, problem := range stateStructureProblems(fset, files) {
		t.Error(problem)
	}
}

func stateStructureProblems(fset *token.FileSet, files []*ast.File) []string {
	var problems []string
	reject := func(message string) { problems = append(problems, message) }
	info := &types.Info{Types: make(map[ast.Expr]types.TypeAndValue), Defs: make(map[*ast.Ident]types.Object), Uses: make(map[*ast.Ident]types.Object)}
	config := types.Config{Importer: stateRuleImporter{importer.Default(), fset}, Error: func(err error) { reject(err.Error()) }}
	_, _ = config.Check("session", fset, files, info)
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
			if fn.Recv != nil {
				receiver := fn.Recv.List[0].Type
				if named(receiver, "tableState") || named(receiver, "Table") {
					reject("state and Table require pointer receivers")
				}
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
					if len(field.Names) == 0 {
						reject("Table cannot embed state or other fields")
					}
					for _, name := range field.Names {
						fields[name.Name] = true
					}
				}
				if len(fields) != 3 || !fields["mu"] || !fields["state"] || !fields["config"] {
					reject("Table must contain only mu, state and immutable config")
				}
			}
			if fn, ok := n.(*ast.FuncDecl); ok {
				if receiverType(fn, "tableState") {
					checkStateBinding(fn.Recv.List[0].Names[0], fn.Body, methods, reject)
					checkBorrowedValues(fn.Body, info, false, reject)
				}
				if receiverType(fn, "Table") && fn != with && fn.Name.IsExported() {
					checkSingleEntry(fn.Body, info, reject)
				}
			}
			if value, ok := n.(*ast.ValueSpec); ok && named(value.Type, "tableState") {
				reject("state cannot be zero-constructed outside New")
			}
			if literal, ok := n.(*ast.CompositeLit); ok && named(literal.Type, "tableState") {
				// New returns the fresh state directly; there is no local borrow to retain.
				address, _ := parents[literal].(*ast.UnaryExpr)
				field, _ := parents[address].(*ast.KeyValueExpr)
				table, _ := parents[field].(*ast.CompositeLit)
				tableAddress, _ := parents[table].(*ast.UnaryExpr)
				ret, _ := parents[tableAddress].(*ast.ReturnStmt)
				owner := astOwner(literal, parents)
				if address == nil || address.Op != token.AND || field == nil || !named(field.Key, "state") || table == nil || !named(table.Type, "Table") || ret == nil || owner == nil || owner.Name.Name != "New" || owner.Recv != nil {
					reject("state must be constructed directly in New's returned Table")
				}
			}
			if call, ok := n.(*ast.CallExpr); ok && named(call.Fun, "new") && len(call.Args) == 1 && named(call.Args[0], "tableState") {
				reject("state must be constructed directly in New's returned Table")
			}
			if literal, ok := n.(*ast.FuncLit); ok {
				if call, ok := parents[literal].(*ast.CallExpr); ok && len(call.Args) == 2 && call.Args[1] == literal {
					if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "AfterFunc" {
						checkSingleEntry(literal.Body, info, reject)
					}
				}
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
				checkBorrowedValues(literal.Body, info, true, reject)
			}
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if method, ok := info.Uses[sel.Sel].(*types.Func); ok {
					signature, _ := method.Type().(*types.Signature)
					if signature != nil && signature.Recv() != nil && types.TypeString(signature.Recv().Type(), nil) == "*session.Table" && sel.Sel.Name != "with" {
						reject("operations enter state through with, not another Table operation")
					}
				}
				if (sel.Sel.Name == "mu" || sel.Sel.Name == "state") && isTableType(info.TypeOf(sel.X)) {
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

// Resolve reference types with the standard library and the local audit source;
// no go command, export-cache generation or network access is needed here.
type stateRuleImporter struct {
	fallback types.Importer
	fset     *token.FileSet
}

func (i stateRuleImporter) Import(path string) (*types.Package, error) {
	if path != "agentdashboard/terminal/gateway/internal/audit" {
		return i.fallback.Import(path)
	}
	paths, err := filepath.Glob("../audit/*.go")
	if err != nil {
		return nil, err
	}
	var files []*ast.File
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(i.fset, path, nil, 0)
		if err != nil {
			return nil, err
		}
		files = append(files, file)
	}
	cfg := types.Config{Importer: i.fallback}
	return cfg.Check(path, i.fset, files, nil)
}

func astOwner(n ast.Node, parents map[ast.Node]ast.Node) *ast.FuncDecl {
	for n != nil {
		if fn, ok := n.(*ast.FuncDecl); ok {
			return fn
		}
		n = parents[n]
	}
	return nil
}

// Count only this operation's entry, not the independent timer transactions it
// schedules. A direct top-level statement cannot be repeated by a branch/loop.
func checkSingleEntry(body *ast.BlockStmt, info *types.Info, reject func(string)) {
	entries := 0
	var entry ast.Stmt
	ast.Inspect(body, func(n ast.Node) bool {
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		if _, ok := n.(*ast.GoStmt); ok {
			reject("operation must enter synchronously")
		}
		if _, ok := n.(*ast.BranchStmt); ok {
			reject("operation cannot jump across its entry")
		}
		if call, ok := n.(*ast.CallExpr); ok {
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "with" {
				entries++
			}
		}
		return true
	})
	entryIndex := -1
	for index, stmt := range body.List {
		expression, ok := stmt.(*ast.ExprStmt)
		if !ok {
			continue
		}
		call, ok := expression.X.(*ast.CallExpr)
		if !ok {
			continue
		}
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "with" {
			entry = stmt
			entryIndex = index
		}
	}
	if entries != 1 || entry == nil {
		reject("each operation and timer must have exactly one top-level with")
	}
	// End notification bookkeeping belongs to this operation, before its entry.
	needsEndings, declarations := false, 0
	if entry != nil {
		ast.Inspect(entry, func(n ast.Node) bool {
			if address, ok := n.(*ast.UnaryExpr); ok && address.Op == token.AND && types.TypeString(info.TypeOf(address), nil) == "*session.endings" {
				needsEndings = true
			}
			return true
		})
	}
	for _, stmt := range body.List {
		declaration, ok := stmt.(*ast.DeclStmt)
		if !ok {
			continue
		}
		gen, ok := declaration.Decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.VAR {
			continue
		}
		for _, spec := range gen.Specs {
			value := spec.(*ast.ValueSpec)
			if !named(value.Type, "endings") {
				continue
			}
			declarations++
			if len(value.Names) != 1 || len(value.Values) != 0 {
				reject("declare var ended endings before with")
				continue
			}
			finishes := 0
			for index, other := range body.List {
				d, ok := other.(*ast.DeferStmt)
				if !ok {
					continue
				}
				sel, ok := d.Call.Fun.(*ast.SelectorExpr)
				if ok && sel.Sel.Name == "finish" && sameObject(sel.X, value.Names[0]) && index < entryIndex && index > indexOfStmt(body, stmt) {
					finishes++
				}
			}
			if finishes != 1 {
				reject("defer ended.finish must precede with")
			}
		}
	}
	if needsEndings && declarations != 1 {
		reject("ending operations require local var ended endings")
	}
}
func indexOfStmt(body *ast.BlockStmt, stmt ast.Stmt) int {
	for i, s := range body.List {
		if s == stmt {
			return i
		}
	}
	return -1
}

func mutableBorrow(typ types.Type) bool {
	if typ == nil {
		return false
	}
	switch typ.Underlying().(type) {
	case *types.Pointer, *types.Map, *types.Slice, *types.Signature, *types.Chan:
		return true
	}
	return types.TypeString(typ, nil) == "session.tableState"
}

// Local reference aliases are safe during the borrow. Values such as Session,
// strings and bools may leave it; shared references must remain in its scope.
func checkBorrowedValues(body *ast.BlockStmt, info *types.Info, callback bool, reject func(string)) {
	parents := stateNodeParents(body)
	local := func(expr ast.Expr) bool {
		for {
			switch e := expr.(type) {
			case *ast.SelectorExpr:
				expr = e.X
			case *ast.IndexExpr:
				expr = e.X
			case *ast.StarExpr:
				expr = e.X
			default:
				id, ok := expr.(*ast.Ident)
				if !ok {
					return false
				}
				if id.Name == "_" {
					return true
				}
				obj := info.ObjectOf(id)
				return obj != nil && obj.Pos() >= body.Pos() && obj.Pos() < body.End()
			}
		}
	}
	ast.Inspect(body, func(n ast.Node) bool {
		if literal, ok := n.(*ast.FuncLit); ok && withLiteral(literal, parents) {
			return false
		}
		if _, ok := n.(*ast.GoStmt); ok {
			reject("no goroutine may capture a state borrow")
		}
		if assignment, ok := n.(*ast.AssignStmt); ok {
			for index, rhs := range assignment.Rhs {
				typ := info.TypeOf(rhs)
				if tuple, ok := typ.(*types.Tuple); ok {
					for j := 0; j < tuple.Len() && j < len(assignment.Lhs); j++ {
						if mutableBorrow(tuple.At(j).Type()) && !local(assignment.Lhs[j]) {
							reject("mutable result leaves state borrow")
						}
					}
				} else if mutableBorrow(typ) && index < len(assignment.Lhs) && !local(assignment.Lhs[index]) {
					// State helpers may update their state/parameters. Their receiver itself
					// is checked separately; callback assignments must stay callback-local.
					if callback || !stateParameterTarget(assignment.Lhs[index], info) {
						reject("mutable reference leaves state borrow")
					}
				}
			}
		}
		if send, ok := n.(*ast.SendStmt); ok && mutableBorrow(info.TypeOf(send.Value)) {
			reject("mutable reference sent on channel")
		}
		if ret, ok := n.(*ast.ReturnStmt); ok && callback {
			for _, expr := range ret.Results {
				if mutableBorrow(info.TypeOf(expr)) {
					reject("mutable reference returned from borrow")
				}
			}
		}
		if call, ok := n.(*ast.CallExpr); ok {
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "finish" {
				independent := false
				for parent := parents[call]; parent != nil; parent = parents[parent] {
					if literal, ok := parent.(*ast.FuncLit); ok {
						if invocation, ok := parents[literal].(*ast.CallExpr); ok && len(invocation.Args) == 2 && invocation.Args[1] == literal {
							if selector, ok := invocation.Fun.(*ast.SelectorExpr); ok && selector.Sel.Name == "AfterFunc" {
								independent = true
							}
						}
						break
					}
				}
				if !independent {
					reject("end callbacks must run after with")
				}
			}
			if signature, ok := info.TypeOf(call.Fun).(*types.Signature); ok && signature.Recv() == nil {
				if id, ok := call.Fun.(*ast.Ident); ok {
					if _, ok := info.ObjectOf(id).(*types.Var); ok {
						reject("callback invoked inside with")
					}
				}
				if _, ok := call.Fun.(*ast.IndexExpr); ok {
					reject("callback invoked inside with")
				}
			}
		}
		id, ok := n.(*ast.Ident)
		if !ok || !mutableBorrow(info.TypeOf(id)) {
			return true
		}
		obj := info.Uses[id]
		if obj == nil || obj.Pos() < body.Pos() || obj.Pos() >= body.End() {
			return true
		}
		for parent := parents[id]; parent != nil; parent = parents[parent] {
			if _, ok := parent.(*ast.FuncLit); ok {
				reject("nested closure retains mutable state handle")
				break
			}
		}
		return true
	})
}
func stateParameterTarget(expr ast.Expr, info *types.Info) bool {
	for {
		switch e := expr.(type) {
		case *ast.SelectorExpr:
			expr = e.X
		case *ast.IndexExpr:
			expr = e.X
		default:
			id, ok := expr.(*ast.Ident)
			if !ok {
				return false
			}
			typ := info.TypeOf(id)
			return typ != nil && (types.TypeString(typ, nil) == "*session.tableState" || types.TypeString(typ, nil) == "*session.endings")
		}
	}
}

func isTableType(typ types.Type) bool {
	if typ == nil {
		return false
	}
	name := types.TypeString(typ, nil)
	return name == "*session.Table" || name == "session.Table"
}
