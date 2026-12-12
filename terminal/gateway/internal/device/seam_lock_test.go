package device

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

// The small rule rejects only storage ownership, lock-owner and direct
// reentry/asynchrony violations. Interleavings are tested through behavior.
func TestSmallRegistryRule(t *testing.T) {
	const owner = `func(r *Registry) with(fn func(*registryState)){r.mu.Lock();defer r.mu.Unlock();fn(r.state)}`
	const retry = `func(r *Registry) with(fn func(*registryState)){r.mu.Lock();defer r.mu.Unlock();r.state.retry(r);fn(r.state)}`
	const retryHelper = `func(s *registryState) retry(r *Registry){}`
	const prefix = `package device
 import("sync";"agentdashboard/terminal/gateway/internal/webauthn")
 type Config struct{};type registryState struct{killed bool}
 type Registry struct{mu sync.Mutex;state *registryState;config Config;verifier *webauthn.Verifier}
 `
	cases := []struct {
		name, change, extra string
		valid               bool
	}{
		{"baseline", owner, "", true},
		{"callback-alias", strings.Replace(owner, "func(r", "type callback = func(*registryState);func(r", 1), "", true},
		{"alias-used", "type callback = func(*registryState);" + strings.Replace(owner, "fn func(*registryState)", "fn callback", 1), "", true},
		{"renamed-owner", `func(reg *Registry) with(borrow func(*registryState)){reg.mu.Lock();defer reg.mu.Unlock();borrow(reg.state)}`, "", true},
		{"helpers", owner, `func (*Registry) pure(){};func wipe(s *registryState){s.killed=false};func(r *Registry) Clear(){r.with(func(s *registryState){wipe(s)})}`, true},
		{"multiple-borrows", owner, `func(r *Registry) Clear(){r.with(func(s *registryState){});r.with(func(s *registryState){})}`, true},
		{"direct-state", owner, `func(r *Registry) Clear(){_=r.state.killed}`, false},
		{"nested-with", owner, `func(r *Registry) Clear(){r.with(func(s *registryState){r.with(func(s *registryState){})})}`, false},
		{"exported-reentry", owner, `func(r *Registry) Clear(){r.with(func(s *registryState){r.Clear()})}`, false},
		{"goroutine", owner, `func(r *Registry) Clear(){r.with(func(s *registryState){go func(){}()})}`, false},
		{"wrong-lock", strings.Replace(owner, "r.mu.Lock()", "(&sync.Mutex{}).Lock()", 1), "", false},
		{"early-unlock", strings.Replace(owner, "defer r.mu.Unlock()", "r.mu.Unlock()", 1), "", false},
		{"value-owner", strings.Replace(owner, "r *Registry", "r Registry", 1), "", false},
		{"wrong-state", strings.Replace(owner, "fn(r.state)", "fn(nil)", 1), "", false},
		// DS1: the owner may retry an unsaved state, under the lock, before fn.
		{"retry", retry, retryHelper, true},
		{"retry-before-lock", strings.Replace(owner, "r.mu.Lock();", "r.state.retry(r);r.mu.Lock();", 1), retryHelper, false},
		{"retry-after-fn", strings.Replace(owner, "fn(r.state)", "fn(r.state);r.state.retry(r)", 1), retryHelper, false},
		{"retry-twice", strings.Replace(retry, "r.state.retry(r);", "r.state.retry(r);r.state.retry(r);", 1), retryHelper, false},
		{"other-helper", strings.Replace(retry, "r.state.retry(r)", "r.state.persist(r)", 1), retryHelper + `;func(s *registryState) persist(r *Registry){}`, false},
		{"other-argument", strings.Replace(retry, "r.state.retry(r)", "r.state.retry(nil)", 1), retryHelper, false},
		{"extra-argument", strings.Replace(retry, "r.state.retry(r)", "r.state.retry(r, r)", 1), `func(s *registryState) retry(r, q *Registry){}`, false},
		{"other-receiver", strings.Replace(retry, "r.state.retry(r)", "(&registryState{}).retry(r)", 1), retryHelper, false},
		{"other-statement", strings.Replace(retry, "r.state.retry(r)", "r.state.killed=false", 1), retryHelper, false},
		{"goroutine-in-owner", strings.Replace(retry, "r.state.retry(r)", "go r.state.retry(r)", 1), retryHelper, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fset := token.NewFileSet()
			file, e := parser.ParseFile(fset, "fixture.go", prefix+tc.change+";"+tc.extra, 0)
			if e != nil {
				t.Fatal(e)
			}
			problems := registryStructureProblems(fset, []*ast.File{file})
			if (len(problems) == 0) != tc.valid {
				t.Fatalf("valid=%v problems=%v", tc.valid, problems)
			}
		})
	}
}
