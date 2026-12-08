package device

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"
)

// Synthetic packages pin the rule itself, including the ordinary helper and
// alias forms that bypassed the previous syntactic lock counter.
func TestRegistryBorrowRule(t *testing.T) {
	const shape = `package device
 import ("sync"; "io"; "time"; "agentdashboard/terminal/gateway/internal/session"; "agentdashboard/terminal/gateway/internal/audit"; "agentdashboard/terminal/gateway/internal/webauthn")
 type Config struct { Sessions *session.Table; Audit *audit.Log; Random io.Reader; Now func()time.Time }
 type Registry struct { mu sync.Mutex; state *registryState; config Config; verifier *webauthn.Verifier }
 type entry struct { data []byte; created time.Time; session session.Session }
 type registryState struct { killed bool; devices map[string]*entry }
 func (r *Registry) with(fn func(*registryState)){r.mu.Lock();defer r.mu.Unlock();fn(r.state)}
 func (r *Registry) Clear(){r.with(func(s *registryState){s.killed=false})}
 `
	cases := []struct {
		name, extra string
		valid       bool
	}{
		{"pure-unnamed-receiver", `func (*Registry) protocolVersion()string{return "v1"}`, true},
		{"pure-named-receiver", `func(r *Registry) expectedOrigin()string{return "v1"}`, true},
		{"state-receiver-helper", `func(s *registryState) wipe(){s.killed=false};func(r *Registry) Reset(){r.with(func(s *registryState){s.wipe()})}`, true},
		{"state-parameter-helper", `func wipe(s *registryState){s.killed=false};func(r *Registry) Reset(){r.with(func(s *registryState){wipe(s)})}`, true},
		{"transitive-state-helpers", `func wipe(s *registryState){s.other()};func(s *registryState) other(){s.killed=false};func(r *Registry) Reset(){r.with(func(s *registryState){wipe(s)})}`, true},
		{"local-borrowed-map", `func(r *Registry) Inspect(){r.with(func(s *registryState){m:=s.devices;_=len(m)})}`, true},
		{"local-borrowed-device", `func(r *Registry) Inspect(){r.with(func(s *registryState){d:=s.devices["x"];_=d.data})}`, true},
		{"session-under-borrow", `func(r *Registry) Revoke(){r.with(func(s *registryState){sessions:=r.config.Sessions;sessions.RevokeDevice("x")})}`, true},
		{"scalar-output", `func(r *Registry) IsKilled()(out bool){r.with(func(s *registryState){out=s.killed});return}`, true},
		{"time-value-output", `func(r *Registry) Created()(out time.Time){r.with(func(s *registryState){out=s.devices["x"].created});return}`, true},
		{"session-value-output", `func(r *Registry) Current()(out session.Session){r.with(func(s *registryState){out=s.devices["x"].session});return}`, true},
		{"state-value-receiver", `func(s registryState) peek()bool{return s.killed}`, false},
		{"constructor", `func New()*Registry{return &Registry{state:&registryState{devices:make(map[string]*entry)}}}`, true},
		{"entropy-outside", `func(r *Registry) Broken(){b:=make([]byte,32);_,_=r.config.Random.Read(b);r.with(func(s *registryState){})}`, false},
		{"clock-outside", `func(r *Registry) Broken(){_=r.config.Now();r.with(func(s *registryState){})}`, false},
		{"indirect-reentry", `func reenter(r *Registry){r.Clear()};func(r *Registry) Broken(){r.with(func(s *registryState){reenter(r)})}`, false},
		{"indirect-split", `func reenter(r *Registry){r.Clear()};func(r *Registry) Broken(){r.with(func(s *registryState){});reenter(r)}`, false},
		{"exported-split", `func(r *Registry) Broken(){r.with(func(s *registryState){});r.Clear()}`, false},
		{"second-state-owner", `type box struct{state *registryState}`, false},
		{"global-state", `var outside map[string]*entry`, false},
		{"exported-method-alias", `func(r *Registry) Broken(){r.with(func(s *registryState){f:=r.Clear;f()})}`, false},
		{"audit-method-alias", `func(r *Registry) record(){_=r.config.Audit.Record(audit.StepUpOk,"","",audit.RootRoute,audit.NoReason)};func(r *Registry) Broken(){r.with(func(s *registryState){f:=r.record;f()})}`, false},
		{"zero-borrows", `func(r *Registry) Broken(){}`, false},
		{"two-borrows", `func(r *Registry) Broken(){r.with(func(s *registryState){});r.with(func(s *registryState){})}`, false},
		{"conditional-borrow", `func(r *Registry) Broken(b bool){if b{r.with(func(s *registryState){})}}`, false},
		{"loop-borrow", `func(r *Registry) Broken(){for range 2{r.with(func(s *registryState){})}}`, false},
		{"closure-borrow", `func(r *Registry) Broken(){func(){r.with(func(s *registryState){})}()}`, false},
		{"named-closure", `func(r *Registry) Broken(){fn:=func(s *registryState){};r.with(fn)}`, false},
		{"private-borrow", `func(r *Registry) helper(){r.with(func(s *registryState){})}`, false},
		{"package-helper-borrow", `func helper(r *Registry){r.with(func(s *registryState){})}`, false},
		{"nested-borrow", `func(r *Registry) Broken(){r.with(func(s *registryState){r.with(func(s *registryState){})})}`, false},
		{"reentrant-exported", `func(r *Registry) Broken(){r.with(func(s *registryState){r.Clear()})}`, false},
		{"reentrant-helper", `func(s *registryState) bad(r *Registry){r.Clear()}`, false},
		{"state-direct", `func(r *Registry) Broken(){_=r.state.killed;r.with(func(s *registryState){})}`, false},
		{"state-local-type", `func(r *Registry) Broken(){var out *registryState;r.with(func(s *registryState){out=s});_=out}`, false},
		{"state-interface-store", `func(r *Registry) Broken(){var out any;r.with(func(s *registryState){out=s});_=out}`, false},
		{"state-helper-return", `func(s *registryState) bad()any{return s}`, false},
		{"state-helper-outside", `func(s *registryState) bad(){};func(r *Registry) Broken(){r.with(func(s *registryState){});(&registryState{}).bad()}`, false},
		{"state-helper-method-value", `func(s *registryState) bad(){};func(r *Registry) Broken(){r.with(func(s *registryState){f:=s.bad;f()})}`, false},
		{"helper-pointer-store", `func(s *registryState) bad(){other:=s;_=other}`, false},
		{"escaped-map", `func(r *Registry) Broken(){var m map[string]*entry;r.with(func(s *registryState){m=s.devices});_=m}`, false},
		{"escaped-device", `func(r *Registry) Broken(){var d *entry;r.with(func(s *registryState){d=s.devices["x"]});_=d}`, false},
		{"escaped-device-alias", `func(r *Registry) Broken(){var d *entry;r.with(func(s *registryState){local:=s.devices["x"];d=local});_=d}`, false},
		{"escaped-range-value", `func(r *Registry) Broken(){var d *entry;r.with(func(s *registryState){for _,v:=range s.devices{d=v}});_=d}`, false},
		{"escaped-append", `func(r *Registry) Broken()(out []*entry){r.with(func(s *registryState){for _,d:=range s.devices{out=append(out,d)}});return}`, false},
		{"escaped-composite", `type box struct{m map[string]*entry};func(r *Registry) Broken()(out box){r.with(func(s *registryState){out=box{m:s.devices}});return}`, false},
		{"escaped-storage-helper", `func stash(dst *map[string]*entry,src map[string]*entry){*dst=src};func(r *Registry) Broken()(out map[string]*entry){r.with(func(s *registryState){stash(&out,s.devices)});return}`, false},
		{"local-storage-helper", `func stash(dst *map[string]*entry,src map[string]*entry){*dst=src};func(r *Registry) Inspect(){r.with(func(s *registryState){var local map[string]*entry;stash(&local,s.devices);_=len(local)})}`, true},
		{"escaped-callback", `func(r *Registry) Broken(){var f func();r.with(func(s *registryState){f=func(){s.killed=false}});f()}`, false},
		{"goroutine", `func(r *Registry) Broken(){r.with(func(s *registryState){go func(){s.killed=false}()})}`, false},
		{"helper-goroutine", `func(s *registryState) bad(){go func(){s.killed=false}()}`, false},
		{"escaped-session-alias", `func(r *Registry) Broken(){sessions:=r.config.Sessions;r.with(func(s *registryState){});sessions.RevokeDevice("x")}`, false},
		{"session-helper-outside", `func(r *Registry) helper(){r.config.Sessions.RevokeDevice("x")}`, false},
		{"session-stored-outside", `func(r *Registry) Broken(){var sessions *session.Table;r.with(func(s *registryState){sessions=r.config.Sessions});sessions.RevokeDevice("x")}`, false},
		{"audit-direct", `func(r *Registry) Broken(){r.with(func(s *registryState){_=r.config.Audit.Record(audit.StepUpOk,"","",audit.RootRoute,audit.NoReason)})}`, false},
		{"audit-helper", `func(r *Registry) record(){_=r.config.Audit.Record(audit.StepUpOk,"","",audit.RootRoute,audit.NoReason)};func(r *Registry) wrapper(){r.record()};func(r *Registry) Broken(){r.with(func(s *registryState){r.wrapper()})}`, false},
		{"with-method-value", `func(r *Registry) Broken(){fn:=r.with;fn(func(s *registryState){})}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			imports := ""
			if strings.Contains(tc.extra, "session.") {
				imports += `import "agentdashboard/terminal/gateway/internal/session";`
			}
			if strings.Contains(tc.extra, "audit.") {
				imports += `import "agentdashboard/terminal/gateway/internal/audit";`
			}
			if strings.Contains(tc.extra, "time.") {
				imports += `import "time";`
			}
			checkRegistryRule(t, []string{shape, "package device\n" + imports + tc.extra}, tc.valid)
		})
	}
	// File boundaries and receiver names do not change the rule.
	moved := strings.Replace(shape, `func (r *Registry) Clear(){r.with(func(s *registryState){s.killed=false})}`, "", 1)
	checkRegistryRule(t, []string{moved, `package device;func(table *Registry) Clear(){table.with(func(state *registryState){state.killed=false})}`}, true)
}

func checkRegistryRule(t *testing.T, sources []string, valid bool) {
	t.Helper()
	fset := token.NewFileSet()
	var files []*ast.File
	for j, source := range sources {
		file, err := parser.ParseFile(fset, string(rune('a'+j))+".go", source, 0)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	problems := registryStructureProblems(fset, files)
	for _, problem := range problems {
		if strings.HasPrefix(problem, "typecheck:") {
			t.Fatalf("fixture setup: %s", problem)
		}
	}
	if (len(problems) == 0) != valid {
		t.Fatalf("valid=%v want=%v problems=%v", len(problems) == 0, valid, problems)
	}
}
