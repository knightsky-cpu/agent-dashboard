package device

import (
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

// The rule is deliberately about the borrow boundary, not helper names or
// interleavings: helpers taking state are usable only inside that boundary.
func TestRegistryCheckAndCommitHaveOneCriticalSection(t *testing.T) {
	fset := token.NewFileSet()
	files, err := registrySources(fset, ".")
	if err != nil {
		t.Fatal(err)
	}
	for _, problem := range registryStructureProblems(fset, files) {
		t.Error(problem)
	}
}

func registrySources(fset *token.FileSet, dir string) ([]*ast.File, error) {
	packages, err := parser.ParseDir(fset, dir, func(f fs.FileInfo) bool { return !strings.HasSuffix(f.Name(), "_test.go") }, 0)
	var files []*ast.File
	for _, pkg := range packages {
		for _, file := range pkg.Files {
			files = append(files, file)
		}
	}
	return files, err
}

// Type-check local imports from source, offline, without a Go subprocess.
type registryImporter struct {
	fset     *token.FileSet
	fallback types.Importer
	cache    map[string]*types.Package
}

func (i *registryImporter) Import(path string) (*types.Package, error) {
	const prefix = "agentdashboard/terminal/gateway/internal/"
	if !strings.HasPrefix(path, prefix) {
		return i.fallback.Import(path)
	}
	if p := i.cache[path]; p != nil {
		return p, nil
	}
	files, err := registrySources(i.fset, filepath.Join("..", strings.TrimPrefix(path, prefix)))
	if err != nil {
		return nil, err
	}
	c := types.Config{Importer: i}
	p, err := c.Check(path, i.fset, files, nil)
	if err == nil {
		i.cache[path] = p
	}
	return p, err
}

func registryNamed(t types.Type, pkg, name string) bool {
	if t == nil {
		return false
	}
	t = types.Unalias(t)
	if p, ok := t.(*types.Pointer); ok {
		t = types.Unalias(p.Elem())
	}
	n, ok := t.(*types.Named)
	return ok && n.Obj().Pkg() != nil && n.Obj().Pkg().Name() == pkg && n.Obj().Name() == name
}
func registryReference(t types.Type) bool {
	if t == nil || types.Identical(t, types.Universe.Lookup("error").Type()) {
		return false
	}
	// These APIs expose immutable values. Inspecting time.Time's private
	// location pointer would mistake an ordinary value copy for a state leak.
	if n, ok := types.Unalias(t).(*types.Named); ok && n.Obj().Pkg() != nil {
		pkg, name := n.Obj().Pkg().Path(), n.Obj().Name()
		if pkg == "time" && name == "Time" || pkg == "agentdashboard/terminal/gateway/internal/session" && name == "Session" {
			return false
		}
	}
	switch t.Underlying().(type) {
	case *types.Pointer, *types.Map, *types.Slice, *types.Signature, *types.Interface, *types.Chan:
		return true
	}
	if s, ok := t.Underlying().(*types.Struct); ok {
		for j := 0; j < s.NumFields(); j++ {
			if registryReference(s.Field(j).Type()) {
				return true
			}
		}
	}
	return false
}
func registryParents(root ast.Node) map[ast.Node]ast.Node {
	parents := map[ast.Node]ast.Node{}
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

func registryStructureProblems(fset *token.FileSet, files []*ast.File) (problems []string) {
	reject := func(n ast.Node, message string) {
		problems = append(problems, fmt.Sprintf("%s: %s", fset.Position(n.Pos()), message))
	}
	info := &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Uses: map[*ast.Ident]types.Object{}, Defs: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}
	c := types.Config{Importer: &registryImporter{fset, importer.Default(), map[string]*types.Package{}}, Error: func(err error) { problems = append(problems, "typecheck: "+err.Error()) }}
	if _, err := c.Check("device", fset, files, info); err != nil {
		return
	}
	isState := func(t types.Type) bool { return registryNamed(t, "device", "registryState") }
	isRegistry := func(t types.Type) bool { return registryNamed(t, "device", "Registry") }
	target := func(call *ast.CallExpr) types.Object {
		switch f := call.Fun.(type) {
		case *ast.Ident:
			return info.Uses[f]
		case *ast.SelectorExpr:
			if s := info.Selections[f]; s != nil {
				return s.Obj()
			}
			return info.Uses[f.Sel]
		}
		return nil
	}
	helpers := map[types.Object]bool{}
	audited := map[types.Object]bool{}
	enters := map[types.Object]bool{}
	funcs := map[types.Object]*ast.FuncDecl{}
	var owner *ast.FuncDecl
	for _, file := range files {
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			obj := info.Defs[fn.Name]
			funcs[obj] = fn
			sig := obj.Type().(*types.Signature)
			if sig.Recv() != nil && isRegistry(sig.Recv().Type()) && fn.Name.IsExported() {
				enters[obj] = true
			}
			if sig.Recv() != nil && isRegistry(sig.Recv().Type()) && fn.Name.Name == "with" {
				owner = fn
			}
			if sig.Recv() != nil && isState(sig.Recv().Type()) {
				helpers[obj] = true
				if _, pointer := types.Unalias(sig.Recv().Type()).(*types.Pointer); !pointer {
					reject(fn, "state helpers must borrow through a pointer receiver")
				}
			}
			for j := 0; j < sig.Params().Len(); j++ {
				if isState(sig.Params().At(j).Type()) {
					helpers[obj] = true
				}
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if s, ok := n.(*ast.SelectorExpr); ok && registryNamed(info.TypeOf(s.X), "audit", "Log") {
					audited[obj] = true
				}
				return true
			})
		}
	}
	// Propagate audit effects through ordinary wrappers such as recordStep.
	for changed := true; changed; {
		changed = false
		for obj, fn := range funcs {
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok {
					for _, effect := range []map[types.Object]bool{audited, enters} {
						if effect[info.Uses[id]] && !effect[obj] {
							effect[obj] = true
							changed = true
						}
					}
				}
				return true
			})
		}
	}
	if owner == nil {
		problems = append(problems, "missing Registry.with")
		return
	}
	if !registryLockOwnerValid(owner, info) {
		reject(owner, "with must lock r.mu, defer r.mu.Unlock, and invoke fn(r.state)")
	}
	withObj := info.Defs[owner.Name]
	for _, file := range files {
		parents := registryParents(file)
		enclosing := func(n ast.Node) *ast.FuncDecl {
			for p := n; p != nil; p = parents[p] {
				if fn, ok := p.(*ast.FuncDecl); ok {
					return fn
				}
			}
			return nil
		}
		borrow := func(lit *ast.FuncLit) bool {
			call, ok := parents[lit].(*ast.CallExpr)
			return ok && len(call.Args) == 1 && call.Args[0] == lit && target(call) == withObj
		}
		context := func(n ast.Node) ast.Node {
			for p := n; p != nil; p = parents[p] {
				if lit, ok := p.(*ast.FuncLit); ok && borrow(lit) {
					return lit
				}
				if fn, ok := p.(*ast.FuncDecl); ok && helpers[info.Defs[fn.Name]] {
					return fn
				}
			}
			return nil
		}
		ast.Inspect(file, func(n ast.Node) bool {
			if n == nil {
				return true
			}
			fn := enclosing(n)
			locked := context(n) != nil
			switch x := n.(type) {
			case *ast.GenDecl:
				if x.Tok == token.VAR && parents[x] == file {
					reject(x, "mutable package state outside registry state")
				}
			case *ast.TypeSpec:
				if x.Name.Name == "Registry" {
					st, ok := x.Type.(*ast.StructType)
					if !ok {
						reject(x, "Registry must own its storage")
						break
					}
					want := map[string]string{"mu": "sync.Mutex", "state": "*device.registryState", "config": "device.Config", "verifier": "*agentdashboard/terminal/gateway/internal/webauthn.Verifier"}
					for _, field := range st.Fields.List {
						if len(field.Names) != 1 {
							reject(field, "Registry fields must be explicit and individually declared")
							continue
						}
						name := field.Names[0].Name
						if expected, ok := want[name]; !ok || types.TypeString(info.TypeOf(field.Type), nil) != expected {
							reject(field, "Registry storage must contain only its mutex, config, verifier and state")
						}
						delete(want, name)
					}
					if len(want) != 0 {
						reject(x, "Registry storage is missing required fields")
					}
				}
			case *ast.FuncDecl:
				if x == owner {
					return true
				}
				sig := info.Defs[x.Name].Type().(*types.Signature)
				exported := sig.Recv() != nil && isRegistry(sig.Recv().Type()) && x.Name.IsExported()
				entries := 0
				ast.Inspect(x.Body, func(node ast.Node) bool {
					if call, ok := node.(*ast.CallExpr); ok && target(call) == withObj {
						entries++
					}
					return true
				})
				if exported && entries != 1 {
					reject(x, "exported operation must borrow exactly once")
				}
				if !exported && entries != 0 {
					reject(x, "only exported operations may borrow state")
				}
			case *ast.CallExpr:
				obj := target(x)
				if obj == withObj {
					stmt, ok := parents[x].(*ast.ExprStmt)
					if !ok || fn == nil || parents[stmt] != fn.Body {
						reject(x, "with must be a direct unconditional statement")
					}
					if len(x.Args) != 1 {
						reject(x, "with needs one inline closure")
					} else if _, ok := x.Args[0].(*ast.FuncLit); !ok {
						reject(x, "with needs an inline closure")
					}
				}
				if enters[obj] && fn != nil {
					sig := info.Defs[fn.Name].Type().(*types.Signature)
					operation := sig.Recv() != nil && isRegistry(sig.Recv().Type()) && fn.Name.IsExported()
					if locked || operation {
						reject(x, "operation reentry or split through helper")
					}
				}
				if helpers[obj] && !locked {
					reject(x, "state helper called outside borrow")
				}
				if audited[obj] && locked {
					reject(x, "audit write inside borrow")
				}
				if sel, ok := x.Fun.(*ast.SelectorExpr); ok && isRegistry(info.TypeOf(sel.X)) && sel.Sel.IsExported() && locked {
					reject(x, "exported Registry call inside borrow")
				}
			case *ast.SelectorExpr:
				if info.Types[x].IsValue() && !locked && fn != nil && fn.Name.Name != "New" {
					if isRegistry(info.TypeOf(x.X)) && x.Sel.Name == "verifier" {
						reject(x, "verifier outside borrow")
					}
					if registryNamed(info.TypeOf(x.X), "device", "Config") && (x.Sel.Name == "Random" || x.Sel.Name == "Now") {
						reject(x, "configuration seam outside borrow")
					}
				}
				if isRegistry(info.TypeOf(x.X)) && (x.Sel.Name == "state" || x.Sel.Name == "mu") && fn != owner {
					reject(x, "state/mutex reachable only in with")
				}
				if s := info.Selections[x]; s != nil && s.Obj() == withObj {
					if call, ok := parents[x].(*ast.CallExpr); !ok || call.Fun != x {
						reject(x, "with method value escapes")
					}
				}
				if registryNamed(info.TypeOf(x), "session", "Table") && info.Types[x].IsValue() && !locked && (fn == nil || fn.Name.Name != "New" && fn.Name.Name != "Kill" && fn.Name.Name != "ClearKill") {
					reject(x, "session handle outside borrow")
				}
				if registryNamed(info.TypeOf(x), "audit", "Log") && info.Types[x].IsValue() && locked {
					reject(x, "audit handle inside borrow")
				}
			case *ast.GoStmt:
				if locked {
					reject(x, "goroutine inside borrow")
				}
			case *ast.Ident:
				obj := info.Uses[x]
				if obj == nil {
					return true
				}
				if locked && (audited[obj] || enters[obj]) {
					reject(x, "effectful function reference inside borrow")
				}
				if helpers[obj] {
					call, ok := parents[x].(*ast.CallExpr)
					if sel, yes := parents[x].(*ast.SelectorExpr); yes {
						call, ok = parents[sel].(*ast.CallExpr)
					}
					if !ok || target(call) != obj || !locked {
						reject(x, "state helper may only be called under borrow")
					}
				}
				// State type occurrences may declare the owner, its field, callback
				// parameters, helper parameters/receivers, or initial storage in New.
				if _, ok := obj.(*types.TypeName); ok && isState(obj.Type()) {
					allowed := false
					for p := parents[x]; p != nil; p = parents[p] {
						if ts, ok := p.(*ast.TypeSpec); ok {
							allowed = ts.Name.Name == "Registry"
							break
						}
						if lit, ok := p.(*ast.FuncLit); ok {
							allowed = borrow(lit) && x.Pos() < lit.Body.Pos()
							break
						}
						if f, ok := p.(*ast.FuncDecl); ok {
							allowed = f == owner || f.Name.Name == "New"
							if helpers[info.Defs[f.Name]] {
								allowed = false
								for _, fields := range []*ast.FieldList{f.Recv, f.Type.Params} {
									if fields != nil && x.Pos() >= fields.Pos() && x.End() <= fields.End() {
										allowed = true
									}
								}
							}
							break
						}
					}
					if !allowed {
						reject(x, "state type used outside borrow parameters")
					}
				}
				if isState(info.TypeOf(x)) {
					if kv, ok := parents[x].(*ast.KeyValueExpr); ok && kv.Key == x {
						return true
					}
					if _, typ := obj.(*types.TypeName); typ {
						return true
					}
					if fn == owner {
						return true
					}
					allowed := false
					if sel, ok := parents[x].(*ast.SelectorExpr); ok && sel.X == x {
						allowed = locked
					}
					if call, ok := parents[x].(*ast.CallExpr); ok && helpers[target(call)] {
						allowed = locked
					}
					if !allowed {
						reject(x, "state pointer returned, stored, or passed outside helper")
					}
				}
			}
			return true
		})
		// Track references derived from state so maps, devices and closures cannot
		// be assigned to an outer variable or object and used after unlocking.
		tainted := map[types.Object]bool{}
		object := func(id *ast.Ident) types.Object {
			if o := info.Uses[id]; o != nil {
				return o
			}
			return info.Defs[id]
		}
		var derived func(ast.Expr) bool
		derived = func(e ast.Expr) bool {
			if e == nil {
				return false
			}
			if isState(info.TypeOf(e)) || registryNamed(info.TypeOf(e), "session", "Table") {
				return true
			}
			switch x := e.(type) {
			case *ast.Ident:
				return tainted[object(x)]
			case *ast.SelectorExpr:
				return registryReference(info.TypeOf(x)) && derived(x.X)
			case *ast.IndexExpr:
				return registryReference(info.TypeOf(x)) && derived(x.X)
			case *ast.SliceExpr:
				return derived(x.X)
			case *ast.StarExpr:
				return derived(x.X) && registryReference(info.TypeOf(x))
			case *ast.UnaryExpr:
				return derived(x.X)
			case *ast.ParenExpr:
				return derived(x.X)
			case *ast.CompositeLit:
				for _, element := range x.Elts {
					if kv, ok := element.(*ast.KeyValueExpr); ok {
						element = kv.Value
					}
					if derived(element) {
						return true
					}
				}
			case *ast.CallExpr:
				if builtin, ok := target(x).(*types.Builtin); ok && builtin.Name() == "append" {
					for _, arg := range x.Args {
						if derived(arg) {
							return true
						}
					}
				}
				return helpers[target(x)]
			case *ast.FuncLit:
				found := false
				ast.Inspect(x.Body, func(n ast.Node) bool {
					if id, ok := n.(*ast.Ident); ok && (isState(info.TypeOf(id)) || tainted[object(id)]) {
						found = true
					}
					return true
				})
				return found
			}
			return false
		}
		for changed := true; changed; {
			changed = false
			ast.Inspect(file, func(n ast.Node) bool {
				mark := func(lhs ast.Expr, rhs ast.Expr) {
					id, ok := lhs.(*ast.Ident)
					if ok && registryReference(info.TypeOf(id)) && derived(rhs) && !tainted[object(id)] {
						tainted[object(id)] = true
						changed = true
					}
				}
				switch x := n.(type) {
				case *ast.AssignStmt:
					for j, lhs := range x.Lhs {
						if len(x.Rhs) == 1 {
							mark(lhs, x.Rhs[0])
						} else if j < len(x.Rhs) {
							mark(lhs, x.Rhs[j])
						}
					}
				case *ast.ValueSpec:
					for j, id := range x.Names {
						if j < len(x.Values) {
							mark(id, x.Values[j])
						}
					}
				case *ast.RangeStmt:
					if x.Key != nil {
						mark(x.Key, x.X)
					}
					if x.Value != nil {
						mark(x.Value, x.X)
					}
				}
				return true
			})
		}
		ast.Inspect(file, func(n ast.Node) bool {
			root := context(n)
			if root == nil {
				return true
			}
			check := func(lhs, rhs ast.Expr) {
				if !derived(rhs) || !registryReference(info.TypeOf(lhs)) {
					return
				}
				if id, ok := lhs.(*ast.Ident); ok {
					obj := object(id)
					if obj != nil && obj.Pos() > root.Pos() && obj.Pos() < root.End() {
						return
					}
				} else if derived(lhs) {
					return
				}
				reject(lhs, "borrowed reference stored outside borrow")
			}
			switch x := n.(type) {
			case *ast.CallExpr:
				// A non-state helper must not bridge a borrowed reference to an
				// external output slot. Local scratch slots remain under borrow.
				if funcs[target(x)] == nil || helpers[target(x)] {
					break
				}
				borrowed := false
				for _, arg := range x.Args {
					borrowed = borrowed || derived(arg)
				}
				if !borrowed {
					break
				}
				for _, arg := range x.Args {
					pointer, ok := info.TypeOf(arg).Underlying().(*types.Pointer)
					if !ok || !registryReference(pointer.Elem()) || derived(arg) {
						continue
					}
					if addr, ok := arg.(*ast.UnaryExpr); ok && addr.Op == token.AND {
						if id, ok := addr.X.(*ast.Ident); ok {
							obj := object(id)
							if obj != nil && obj.Pos() > root.Pos() && obj.Pos() < root.End() {
								continue
							}
						}
					}
					reject(arg, "borrowed reference passed to external storage helper")
				}
			case *ast.AssignStmt:
				for j, lhs := range x.Lhs {
					if len(x.Rhs) == 1 {
						check(lhs, x.Rhs[0])
					} else if j < len(x.Rhs) {
						check(lhs, x.Rhs[j])
					}
				}
			case *ast.ReturnStmt:
				if _, helper := root.(*ast.FuncDecl); !helper {
					for _, e := range x.Results {
						if derived(e) {
							reject(e, "borrowed reference returned")
						}
					}
				}
			case *ast.FuncLit:
				if !borrow(x) && derived(x) {
					call, ok := parents[x].(*ast.CallExpr)
					if !ok || call.Fun != x && !helpers[target(call)] {
						reject(x, "state-capturing callback escapes")
					}
				}
			}
			return true
		})
	}
	return
}
