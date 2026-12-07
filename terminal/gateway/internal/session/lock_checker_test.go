package session

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestStateRuleRejectsEscapesAndMisplacedLocks(t *testing.T) {
	const shape = `package session
 type Table struct { mu sync.Mutex; state *tableState; config Config }
 type tableState struct { killed bool }
 func(t *Table) with(fn func(*tableState)){ t.mu.Lock(); defer t.mu.Unlock(); fn(t.state) }
 func(s *tableState) clear(){ s.killed=false }
 `
	for _, tc := range []struct {
		name, extra string
		valid       bool
	}{
		{"callback", `func(t *Table) clear(){t.with(func(s *tableState){s.clear()})}`, true},
		{"renamed", `func(table *Table) clear(){table.with(func(state *tableState){state.killed=false})}`, true},
		{"timer", `func(t *Table) timer(){t.config.AfterFunc(1,func(){t.with(func(s *tableState){s.clear()})})}`, true},
		{"read-outside", `func(t *Table) clear(){_=t.state.killed}`, false},
		{"mutex-outside", `func(t *Table) clear(){t.mu.Lock()}`, false},
		{"alias", `func(t *Table) clear(){t.with(func(s *tableState){copy:=s; _=copy})}`, false},
		{"field", `func(t *Table) clear(){t.with(func(s *tableState){box.saved=s})}`, false},
		{"global", `func(t *Table) clear(){t.with(func(s *tableState){saved=s})}`, false},
		{"channel", `func(t *Table) clear(){t.with(func(s *tableState){ch<-s})}`, false},
		{"goroutine", `func(t *Table) clear(){t.with(func(s *tableState){go func(){s.killed=false}()})}`, false},
		{"callback-escape", `func(t *Table) clear(){t.with(func(s *tableState){later=func(){s.killed=false}})}`, false},
		{"method-value", `func(t *Table) clear(){t.with(func(s *tableState){later=s.clear})}`, false},
		{"parameter-escape", `func(t *Table) clear(){t.with(func(s *tableState){later(s)})}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file, err := parser.ParseFile(token.NewFileSet(), "fixture.go", shape+tc.extra, 0)
			if err != nil {
				t.Fatal(err)
			}
			problems := stateStructureProblems([]*ast.File{file})
			if (len(problems) == 0) != tc.valid {
				t.Fatal(fmt.Sprint(problems))
			}
		})
	}
}
