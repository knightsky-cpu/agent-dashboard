package session

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

type lockDiagnostics struct{ errors []string }

func (*lockDiagnostics) Helper()             {}
func (d *lockDiagnostics) Error(args ...any) { d.errors = append(d.errors, fmt.Sprint(args...)) }
func (d *lockDiagnostics) Errorf(format string, args ...any) {
	d.errors = append(d.errors, fmt.Sprintf(format, args...))
}

// Fixtures exercise the checker itself so syntax restrictions cannot quietly
// disappear, and ordinary lock-preserving refactors stay accepted.
func TestLockCheckerRecognisesOwnership(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		valid      bool
	}{
		{"direct", `t.mu.Lock(); defer t.mu.Unlock(); t.killed = false`, true},
		{"renamed", `table.mu.Lock(); defer table.mu.Unlock(); table.killed = false`, true},
		{"deferred-closure", `t.mu.Lock(); defer func(){ t.mu.Unlock() }(); t.killed = false`, true},
		{"pure-closure", `t.mu.Lock(); defer t.mu.Unlock(); f := func(x int) int { return x+1 }; _ = f(1); t.killed = false`, true},
		{"timer", `t.mu.Lock(); defer t.mu.Unlock(); t.config.AfterFunc(1, func(){ t.mu.Lock(); defer t.mu.Unlock(); t.killed = false })`, true},
		{"mutex-address", `t.mu.Lock(); defer t.mu.Unlock(); mu := &t.mu; mu.Unlock(); mu.Lock()`, false},
		{"mutex-address-call", `t.mu.Lock(); defer t.mu.Unlock(); (&t.mu).Unlock(); (&t.mu).Lock()`, false},
		{"method-value", `t.mu.Lock(); defer t.mu.Unlock(); unlock := t.mu.Unlock; unlock()`, false},
		{"receiver-alias", `s := t; t.mu.Lock(); defer t.mu.Unlock(); s.killed = false`, false},
		{"receiver-dereference", `(*t).killed = false; t.mu.Lock(); defer t.mu.Unlock()`, false},
		{"helper-argument", `checkKilled(t); t.mu.Lock(); defer t.mu.Unlock()`, false},
		{"goto", `if true { goto unlocked }; t.mu.Lock(); defer t.mu.Unlock(); unlocked: t.killed = false`, false},
		{"label", `t.mu.Lock(); defer t.mu.Unlock(); label: for { break label }`, false},
		{"iife", `var killed bool; func(){ t.mu.Lock(); defer t.mu.Unlock(); killed = t.killed }(); t.mu.Lock(); defer t.mu.Unlock(); _ = killed`, false},
		{"synchronous-closure", `t.mu.Lock(); defer t.mu.Unlock(); f := func(){ t.mu.Lock(); defer t.mu.Unlock() }; f()`, false},
		{"fake-timer", `func(){ t.mu.Lock(); defer t.mu.Unlock(); t.killed = false }(); t.mu.Lock(); defer t.mu.Unlock()`, false},
		{"state-before-lock", `if t.killed { return }; t.mu.Lock(); defer t.mu.Unlock()`, false},
		{"nested-window", `t.mu.Lock(); defer t.mu.Unlock(); if true { t.mu.Unlock(); t.mu.Lock() }`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			receiver := "t"
			if tc.name == "renamed" {
				receiver = "table"
			}
			file, err := parser.ParseFile(token.NewFileSet(), "fixture.go", "package session; func ("+receiver+" *Table) example(){"+tc.body+"}", 0)
			if err != nil {
				t.Fatal(err)
			}
			fn := file.Decls[0].(*ast.FuncDecl)
			diagnostics := &lockDiagnostics{}
			checkTableCriticalSection(diagnostics, fn.Body, fn.Recv.List[0].Names[0], false, false)
			if (len(diagnostics.errors) == 0) != tc.valid {
				t.Fatalf("valid=%v diagnostics=%v", tc.valid, diagnostics.errors)
			}
		})
	}
}
