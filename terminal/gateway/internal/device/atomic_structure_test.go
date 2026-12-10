package device

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"strings"
	"testing"
)

func TestRegistrySmallRule(t *testing.T) {
	fset := token.NewFileSet()
	packages, e := parser.ParseDir(fset, ".", func(f fs.FileInfo) bool { return !strings.HasSuffix(f.Name(), "_test.go") }, 0)
	if e != nil {
		t.Fatal(e)
	}
	var files []*ast.File
	for _, pkg := range packages {
		for _, file := range pkg.Files {
			files = append(files, file)
		}
	}
	for _, p := range registryStructureProblems(fset, files) {
		t.Error(p)
	}
}

func typeName(e ast.Expr) string {
	if p, ok := e.(*ast.StarExpr); ok {
		e = p.X
	}
	if id, ok := e.(*ast.Ident); ok {
		return id.Name
	}
	return ""
}
func registryStructureProblems(fset *token.FileSet, files []*ast.File) (problems []string) {
	reject := func(n ast.Node, why string) {
		problems = append(problems, fmt.Sprintf("%s: %s", fset.Position(n.Pos()), why))
	}
	helpers := map[string]bool{}
	for _, f := range files {
		for _, d := range f.Decls {
			if fn, ok := d.(*ast.FuncDecl); ok {
				for _, list := range []*ast.FieldList{fn.Recv, fn.Type.Params} {
					if list != nil {
						for _, p := range list.List {
							if typeName(p.Type) == "registryState" {
								helpers[fn.Name.Name] = true
							}
						}
					}
				}
			}
		}
	}
	owners := 0
	for _, f := range files {
		for _, d := range f.Decls {
			if gen, ok := d.(*ast.GenDecl); ok {
				for _, spec := range gen.Specs {
					if ts, ok := spec.(*ast.TypeSpec); ok && ts.Name.Name == "Registry" {
						st, ok := ts.Type.(*ast.StructType)
						if !ok {
							reject(ts, "Registry must be a struct")
							continue
						}
						want := map[string]bool{"mu": true, "state": true, "config": true, "verifier": true}
						for _, field := range st.Fields.List {
							for _, id := range field.Names {
								if !want[id.Name] {
									reject(field, "unexpected Registry field")
								}
								delete(want, id.Name)
							}
							if len(field.Names) == 0 {
								reject(field, "embedded Registry field")
							}
						}
						if len(want) != 0 {
							reject(ts, "missing Registry field")
						}
					}
				}
			}
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			refs := map[string]bool{}
			for _, list := range []*ast.FieldList{fn.Recv, fn.Type.Params} {
				if list != nil {
					for _, p := range list.List {
						if typeName(p.Type) == "Registry" {
							for _, id := range p.Names {
								refs[id.Name] = true
							}
						}
					}
				}
			}
			owner := fn.Recv != nil && typeName(fn.Recv.List[0].Type) == "Registry" && fn.Name.Name == "with"
			if owner {
				owners++
				if !registryLockOwnerValid(fn) {
					reject(fn, "with must lock, defer unlock, call fn(r.state), through a pointer")
				}
			}
			var walk func(ast.Node, bool)
			walk = func(root ast.Node, locked bool) {
				ast.Inspect(root, func(n ast.Node) bool {
					switch x := n.(type) {
					case *ast.SelectorExpr:
						if id, ok := x.X.(*ast.Ident); ok && refs[id.Name] && (x.Sel.Name == "state" || x.Sel.Name == "mu") && !owner {
							reject(x, "state/mutex outside with")
						}
					case *ast.GoStmt:
						if locked {
							reject(x, "goroutine inside with")
						}
					case *ast.CallExpr:
						name := ""
						reg := false
						switch fun := x.Fun.(type) {
						case *ast.Ident:
							name = fun.Name
						case *ast.SelectorExpr:
							name = fun.Sel.Name
							if id, ok := fun.X.(*ast.Ident); ok {
								reg = refs[id.Name]
							}
						}
						if reg && locked && (name == "with" || ast.IsExported(name)) {
							reject(x, "Registry reentry inside with")
						}
						if helpers[name] && !locked {
							reject(x, "state helper outside with")
						}
						if reg && name == "with" {
							for _, arg := range x.Args {
								if lit, ok := arg.(*ast.FuncLit); ok {
									walk(lit.Body, true)
								}
							}
							return false
						}
					}
					return true
				})
			}
			// The lock owner's body runs under the lock it takes (DS1's retry).
			walk(fn.Body, helpers[fn.Name.Name] || owner)
		}
	}
	if owners != 1 {
		problems = append(problems, "expected exactly one Registry.with")
	}
	return
}
