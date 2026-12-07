package session

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/format"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io/fs"
	"strings"
	"testing"
)

// This rule deliberately does not count entries or attempt escape analysis.
// Behaviour tests and -race protect atomicity, snapshots and callback ordering.
func TestTableStateHasSingleLockedEntry(t *testing.T) {
	fset := token.NewFileSet()
	files, err := stateSourceFiles(fset, ".")
	if err != nil {
		t.Fatal(err)
	}
	for _, problem := range stateStructureProblems(fset, files) {
		t.Error(problem)
	}
}

func stateStructureProblems(fset *token.FileSet, files []*ast.File) (problems []string) {
	reject := func(message string) { problems = append(problems, message) }
	info := &types.Info{Types: make(map[ast.Expr]types.TypeAndValue), Selections: make(map[*ast.SelectorExpr]*types.Selection)}
	config := types.Config{Importer: stateRuleImporter{importer.Default(), fset}, Error: func(err error) { reject(err.Error()) }}
	_, _ = config.Check("session", fset, files, info)
	isType := func(typ types.Type, name string) bool {
		return typ != nil && strings.TrimPrefix(typ.String(), "*") == "session."+name
	}
	var with *ast.FuncDecl
	for _, file := range files {
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv == nil {
				continue
			}
			if star, ok := fn.Recv.List[0].Type.(*ast.StarExpr); ok && named(star.X, "Table") && fn.Name.Name == "with" {
				with = fn
			}
		}
	}
	if with == nil || !lockedEntryShape(with) {
		reject("with must only Lock, defer Unlock, and invoke fn with state")
	}
	for _, file := range files {
		parents := stateNodeParents(file)
		isBorrow := func(lit *ast.FuncLit) bool {
			if !withLiteral(lit, parents) {
				return false
			}
			selection := info.Selections[parents[lit].(*ast.CallExpr).Fun.(*ast.SelectorExpr)]
			return selection != nil && isType(selection.Recv(), "Table")
		}
		ast.Inspect(file, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				selection := info.Selections[sel]
				if selection == nil {
					return true
				}
				if isType(selection.Recv(), "tableState") {
					for p := parents[sel]; p != nil; p = parents[p] {
						if lit, ok := p.(*ast.FuncLit); ok {
							if isBorrow(lit) {
								break
							}
							if call, ok := parents[lit].(*ast.CallExpr); ok {
								if selector, ok := call.Fun.(*ast.SelectorExpr); ok && selector.Sel.Name == "AfterFunc" {
									reject("timer state access outside with")
									break
								}
							}
						}
					}
				}
				if isType(selection.Recv(), "Table") {
					if (sel.Sel.Name == "state" || sel.Sel.Name == "mu") && (with == nil || sel.Pos() < with.Pos() || sel.End() > with.End()) {
						reject("Table state and mutex are reached only through with")
					}
					if sel.Sel.IsExported() {
						for p := parents[sel]; p != nil; p = parents[p] {
							if lit, ok := p.(*ast.FuncLit); ok {
								if isBorrow(lit) {
									reject("exported Table call under lock")
								}
								// Scheduled timer callbacks acquire their own lock later.
								if call, ok := parents[lit].(*ast.CallExpr); ok {
									if selector, ok := call.Fun.(*ast.SelectorExpr); ok && selector.Sel.Name == "AfterFunc" {
										break
									}
								}
							}
							if fn, ok := p.(*ast.FuncDecl); ok && fn.Recv != nil {
								if isType(info.TypeOf(fn.Recv.List[0].Type), "tableState") {
									reject("exported Table call in state method")
								}
							}
						}
					}
				}
			}
			if _, ok := n.(*ast.GoStmt); ok {
				for p := parents[n]; p != nil; p = parents[p] {
					if lit, ok := p.(*ast.FuncLit); ok && isBorrow(lit) {
						reject("goroutine inside with")
					}
					if fn, ok := p.(*ast.FuncDecl); ok && fn.Recv != nil && isType(info.TypeOf(fn.Recv.List[0].Type), "tableState") {
						reject("goroutine in state method")
					}
				}
			}
			return true
		})
	}
	return
}

func lockedEntryShape(fn *ast.FuncDecl) bool {
	if len(fn.Recv.List[0].Names) != 1 || len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) != 1 {
		return false
	}
	receiver, param := fn.Recv.List[0].Names[0].Name, fn.Type.Params.List[0].Names[0].Name
	want := fmt.Sprintf("{ %s.mu.Lock(); defer %s.mu.Unlock(); %s(%s.state) }", receiver, receiver, param, receiver)
	block, err := parser.ParseExpr("func()" + want)
	if err != nil {
		return false
	}
	var actual, expected bytes.Buffer
	return format.Node(&actual, token.NewFileSet(), fn.Body) == nil &&
		format.Node(&expected, token.NewFileSet(), block.(*ast.FuncLit).Body) == nil && actual.String() == expected.String()
}

func withLiteral(literal *ast.FuncLit, parents map[ast.Node]ast.Node) bool {
	call, ok := parents[literal].(*ast.CallExpr)
	if !ok || len(call.Args) != 1 || call.Args[0] != literal {
		return false
	}
	selector, ok := call.Fun.(*ast.SelectorExpr)
	return ok && selector.Sel.Name == "with"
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

// Resolve the local audit package without a Go subprocess or network access.
type stateRuleImporter struct {
	fallback types.Importer
	fset     *token.FileSet
}

func (i stateRuleImporter) Import(path string) (*types.Package, error) {
	if path != "agentdashboard/terminal/gateway/internal/audit" {
		return i.fallback.Import(path)
	}
	files, err := stateSourceFiles(i.fset, "../audit")
	if err != nil {
		return nil, err
	}
	config := types.Config{Importer: i.fallback}
	return config.Check(path, i.fset, files, nil)
}

func stateSourceFiles(fset *token.FileSet, dir string) ([]*ast.File, error) {
	packages, err := parser.ParseDir(fset, dir, func(info fs.FileInfo) bool { return !strings.HasSuffix(info.Name(), "_test.go") }, 0)
	var files []*ast.File
	for _, pkg := range packages {
		for _, file := range pkg.Files {
			files = append(files, file)
		}
	}
	return files, err
}
