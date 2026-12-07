package session

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

// The four rules intentionally allow splits and escaped handles: their security
// consequences are guarded by behaviour and race tests, not escape analysis.
func TestSmallStateRule(t *testing.T) {
	const shape = `package session
 import "sync"
 type Config struct { AfterFunc func(func()) }
 type Table struct { mu sync.Mutex; state *tableState; config Config }
 type tableState struct { killed bool; sessions map[string]int }
 func(t *Table) with(fn func(*tableState)){t.mu.Lock();defer t.mu.Unlock();fn(t.state)}
 func(t *Table) Clear(){t.with(func(s *tableState){s.killed=false})}
 `
	for _, tc := range []struct {
		name, extra string
		valid       bool
	}{
		{"state-outside", `func(t *Table) bad(){_=t.state.killed}`, false},
		{"mutex-outside", `func(t *Table) bad(){t.mu.Lock()}`, false},
		{"exported-reentry", `func(t *Table) bad(){t.with(func(s *tableState){t.Clear()})}`, false},
		{"nested-reentry", `func(t *Table) bad(){t.with(func(s *tableState){func(){t.Clear()}()})}`, false},
		{"unrelated-with-goroutine", `type other struct{};func(other) with(fn func()){fn()};func(t *Table) harmless(){other{}.with(func(){go func(){}()})}`, true},
		{"state-method-reentry", `func(s *tableState) bad(t *Table){t.Clear()}`, false},
		{"goroutine", `func(t *Table) bad(){t.with(func(s *tableState){go func(){s.killed=false}()})}`, false},
		{"state-method-goroutine", `func(s *tableState) bad(){go func(){_=len(s.sessions)}()}`, false},
		{"timer-bypass", `func(s *tableState) bad(t *Table){t.config.AfterFunc(func(){s.killed=false})}`, false},
		{"timer-with-borrow", `func(s *tableState) timer(t *Table){t.config.AfterFunc(func(){t.with(func(state *tableState){state.killed=false})})}`, true},
		{"split", `func(t *Table) split(){t.with(func(s *tableState){});t.with(func(s *tableState){})}`, true},
		{"pure-helper", `func identity(v bool)bool{return v};func(t *Table) pure(){t.with(func(s *tableState){s.killed=identity(false)})}`, true},
		{"pure-closure", `func(s *tableState) pure(){check:=func()bool{return false};s.killed=check()}`, true},
		{"conditional-entry", `func(t *Table) conditional(b bool){if b{t.with(func(s *tableState){s.killed=false})}}`, true},
		{"value-receiver", `func(s tableState) value()bool{return s.killed}`, true},
		{"copied-slice", `func(t *Table) copies()(out []string){t.with(func(s *tableState){out=append(out,"copy")});return}`, true},
		{"local-map", `func(t *Table) local(){t.with(func(s *tableState){items:=s.sessions;_=len(items)})}`, true},
		{"unrelated-type", `type other struct{};func(other) with(){};func(t *Table) unrelated(){t.with(func(s *tableState){other{}.with()})}`, true},
		{"config-only-method", `func(t *Table) now()int{return 0};func(t *Table) inspectConfig(){t.with(func(s *tableState){_=t.now()})}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) { checkStateFixture(t, []string{shape, "package session\n" + tc.extra}, tc.valid) })
	}
	for _, body := range []string{
		`fn(t.state)`,
		`t.mu.Lock();t.mu.Unlock();fn(t.state)`,
		`t.mu.Lock();fn(t.state);t.mu.Unlock()`,
	} {
		t.Run("bad-with/"+body, func(t *testing.T) {
			checkStateFixture(t, []string{strings.Replace(shape, `t.mu.Lock();defer t.mu.Unlock();fn(t.state)`, body, 1)}, false)
		})
	}
	// Clear lives in a different file and both receiver and callback are renamed.
	moved := strings.Replace(shape, `func(t *Table) Clear(){t.with(func(s *tableState){s.killed=false})}`, "", 1)
	checkStateFixture(t, []string{moved, `package session
 func(table *Table) Clear(){table.with(func(state *tableState){state.killed=false})}`}, true)
}

func checkStateFixture(t *testing.T, sources []string, valid bool) {
	t.Helper()
	fset := token.NewFileSet()
	var files []*ast.File
	for i, source := range sources {
		file, err := parser.ParseFile(fset, string(rune('a'+i))+".go", source, 0)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	problems := stateStructureProblems(fset, files)
	for _, problem := range problems {
		if strings.Contains(problem, ".go:") {
			t.Fatalf("fixture must typecheck: %s", problem)
		}
	}
	if (len(problems) == 0) != valid {
		t.Fatalf("valid=%v want=%v problems=%v", len(problems) == 0, valid, problems)
	}
}
