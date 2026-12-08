package device

import (
	"strings"
	"testing"
)

// These packages exercise the checker without running unsafe lock owners.
// Dummy locks, extra storage and omitted borrows must fail by inspection.
func TestRegistryStorageAndOwnerRule(t *testing.T) {
	const shape = `package device
import ("sync"; "agentdashboard/terminal/gateway/internal/webauthn")
type Config struct{}
type Registry struct { mu sync.Mutex; state *registryState; config Config; verifier *webauthn.Verifier }
type registryState struct { killed bool }
func (r *Registry) with(fn func(*registryState)){r.mu.Lock();defer r.mu.Unlock();fn(r.state)}
func (r *Registry) Clear(){r.with(func(s *registryState){s.killed=false})}
`
	cases := []struct {
		name, old, replacement string
		valid                  bool
	}{
		{"baseline", "", "", true},
		{"renamed-receiver-and-callback", "func (r *Registry) with(fn func(*registryState)){r.mu.Lock();defer r.mu.Unlock();fn(r.state)}", "func (reg *Registry) with(borrow func(*registryState)){reg.mu.Lock();defer reg.mu.Unlock();borrow(reg.state)}", true},
		{"embedded-mutex", "type Registry struct {", "type Registry struct { sync.Mutex;", false},
		{"embedded-mutable-state", "type Registry struct {", "type extraState struct { unlocked map[string]bool }; type Registry struct { extraState;", false},
		{"second-mutex", "type Registry struct {", "type Registry struct { other sync.Mutex;", false},
		{"extra-field", "type Registry struct {", "type Registry struct { killed bool;", false},
		{"wrong-allowed-field-type", "config Config", "config map[string]bool", false},
		{"missing-field", "verifier *webauthn.Verifier", "", false},
		{"dummy-lock", "r.mu.Lock()", "(&sync.Mutex{}).Lock()", false},
		{"dummy-unlock", "r.mu.Unlock()", "(&sync.Mutex{}).Unlock()", false},
		{"other-registry-lock", "r.mu.Lock()", "(&Registry{}).mu.Lock()", false},
		{"other-registry-unlock", "r.mu.Unlock()", "(&Registry{}).mu.Unlock()", false},
		{"missing-callback", "fn(r.state)", "_ = fn", false},
		{"wrong-callback", "fn(r.state)", "func(*registryState){}(r.state)", false},
		{"wrong-callback-state", "fn(r.state)", "fn(nil)", false},
		{"other-registry-state", "fn(r.state)", "fn((&Registry{}).state)", false},
		{"value-state-receiver", "type registryState struct { killed bool }", "type registryState struct { killed bool }; func(s registryState) peek()bool{return s.killed}", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			source := shape
			if tc.old != "" {
				if strings.Count(source, tc.old) != 1 {
					t.Fatal("fixture replacement must be unique")
				}
				source = strings.Replace(source, tc.old, tc.replacement, 1)
			}
			// Keep the import used in the missing-field fixture.
			source += "\ntype credentialVerifier = webauthn.Verifier\n"
			checkRegistryRule(t, []string{source}, tc.valid)
		})
	}
}
