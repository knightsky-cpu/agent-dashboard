package session

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

func TestStateRuleRejectsEscapesAndMisplacedLocks(t *testing.T) {
	const shape = `package session
 import "sync"
 type Config struct { AfterFunc func(int,func()) }
 type Table struct { mu sync.Mutex; state *tableState; config Config }
 type tableState struct { killed bool }
 func(t *Table) with(fn func(*tableState)){ t.mu.Lock(); defer t.mu.Unlock(); fn(t.state) }
 func(s *tableState) clear(){ s.killed=false }
 var saved *tableState
 var box struct{saved *tableState}
 var ch chan *tableState
 var later func()
 func takeState(*tableState){}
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
		{"parameter-escape", `func(t *Table) clear(){t.with(func(s *tableState){takeState(s)})}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, "fixture.go", shape+tc.extra, 0)
			if err != nil {
				t.Fatal(err)
			}
			problems := stateStructureProblems(fset, []*ast.File{file})
			for _, problem := range problems {
				if strings.Contains(problem, "fixture.go:") {
					t.Fatalf("fixture must typecheck before testing the rule: %s", problem)
				}
			}
			if (len(problems) == 0) != tc.valid {
				t.Fatal(fmt.Sprint(problems))
			}
		})
	}
}

// Ordinary edits that split a transaction or export live state must fail the
// rule even when the scheduler does not expose their race in a plain test run.
func TestStateRuleClosesRestructureGaps(t *testing.T) {
	const shape = `package session
 import "sync"
 type Table struct { mu sync.Mutex; state *tableState; config Config }
 type Config struct { AfterFunc func(int, func()) }
 type tableState struct { killed bool; sessions map[string]*entry; callbacks []func(string) }
 type entry struct { value int }
 type endings struct{}
 func(e *endings) finish(){}
 func(t *Table) with(fn func(*tableState)){ t.mu.Lock(); defer t.mu.Unlock(); fn(t.state) }
 func(s *tableState) clear(){ s.killed=false }
 `
	for _, tc := range []struct {
		name, extra string
		valid       bool
	}{
		{"split-entry", `func(t *Table) Clear(){t.with(func(s *tableState){});t.with(func(s *tableState){s.clear()})}`, false},
		{"loop-entry", `func(t *Table) Clear(){for i:=0;i<2;i++{t.with(func(s *tableState){s.clear()})}}`, false},
		{"branch-entry", `func(t *Table) Clear(){if true{t.with(func(s *tableState){s.clear()})}}`, false},
		{"timer-split", `func(t *Table) Clear(){t.with(func(s *tableState){t.config.AfterFunc(1,func(){t.with(func(s *tableState){});t.with(func(s *tableState){})})})}`, false},
		{"finish-under-lock", `func(t *Table) Clear(){var ended endings;t.with(func(s *tableState){defer ended.finish();s.clear()})}`, false},
		{"finish-after-entry", `func(t *Table) Clear(){var ended endings;t.with(func(s *tableState){s.clear()});defer ended.finish()}`, false},
		{"finish-good", `func(t *Table) Clear(){var ended endings;defer ended.finish();t.with(func(s *tableState){s.clear()})}`, true},
		{"callback-under-lock", `func(t *Table) Clear(){t.with(func(s *tableState){for _, cb:=range s.callbacks{cb("id")}})}`, false},
		{"value-receiver", `func(s tableState) leak(){go func(){_=s.sessions}()}`, false},
		{"zero-state", `var live tableState`, false},
		{"global-endings", `var ended endings;func(t *Table) Clear(){defer ended.finish();t.with(func(s *tableState){useEndings(&ended)})};func useEndings(*endings){}`, false},
		{"helper-finish", `func(s *tableState) finishInside(){var ended endings;ended.finish()}`, false},
		{"construct-outside-new", `func fresh()*tableState{return &tableState{}}`, false},
		{"new-escape", `func New()*Table{st:=&tableState{};go func(){_=st.killed}();return &Table{state:st}}`, false},
		{"map-out", `func(t *Table) Clear(){var leaked map[string]*entry;t.with(func(s *tableState){leaked=s.sessions});_=leaked}`, false},
		{"pointer-out", `func(t *Table) Clear(){var leaked *entry;t.with(func(s *tableState){leaked=s.sessions["id"]});_=leaked}`, false},
		{"slice-out", `func(t *Table) Clear(){var leaked []func(string);t.with(func(s *tableState){leaked=s.callbacks});_=leaked}`, false},
		{"func-out", `func(t *Table) Clear(){var leaked func(string);t.with(func(s *tableState){leaked=s.callbacks[0]});_=leaked}`, false},
		{"global-map", `var leaked map[string]*entry;func(t *Table) Clear(){t.with(func(s *tableState){leaked=s.sessions})}`, false},
		{"field-map", `var box struct{ leaked map[string]*entry };func(t *Table) Clear(){t.with(func(s *tableState){box.leaked=s.sessions})}`, false},
		{"channel-map", `var ch chan map[string]*entry;func(t *Table) Clear(){t.with(func(s *tableState){ch<-s.sessions})}`, false},
		{"capture-map", `var later func();func(t *Table) Clear(){t.with(func(s *tableState){items:=s.sessions;later=func(){_=len(items)}})}`, false},
		{"capture-pointer", `var later func();func(t *Table) Clear(){t.with(func(s *tableState){item:=s.sessions["id"];later=func(){_=item.value}})}`, false},
		{"value-copy", `func(t *Table) Clear(){var killed bool;t.with(func(s *tableState){killed=s.killed});_=killed}`, true},
		{"local-map", `func(t *Table) Clear(){t.with(func(s *tableState){items:=s.sessions;_=len(items)})}`, true},
		{"helper-own-lock", `type limiter struct{mu sync.Mutex;state int};func(l *limiter) add(){l.mu.Lock();defer l.mu.Unlock();l.state++}`, true},
		{"pure-helper", `func identity(v bool)bool{return v};func(t *Table) Clear(){t.with(func(s *tableState){s.killed=identity(false)})}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, "fixture.go", shape+tc.extra, 0)
			if err != nil {
				t.Fatal(err)
			}
			problems := stateStructureProblems(fset, []*ast.File{file})
			for _, problem := range problems {
				if strings.Contains(problem, "fixture.go:") {
					t.Fatalf("fixture must typecheck before testing the rule: %s", problem)
				}
			}
			if (len(problems) == 0) != tc.valid {
				t.Fatalf("valid=%v want=%v problems=%v", len(problems) == 0, tc.valid, problems)
			}
		})
	}
	t.Run("embedded-state", func(t *testing.T) {
		source := strings.Replace(shape, "mu sync.Mutex;", "*tableState; mu sync.Mutex;", 1)
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, "fixture.go", source, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(stateStructureProblems(fset, []*ast.File{file})) == 0 {
			t.Fatal("embedded state accepted")
		}
	})
}
