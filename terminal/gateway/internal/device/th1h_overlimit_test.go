package device

import (
	"errors"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// TH1H coverage (TH1-4, docs/briefs/th1-terminal-defects.md): a saved state
// whose owners frame is already over the limit still loads, a revoke shrinks
// it, and growth from it is refused. These pass on the code as it stands;
// they pin the behaviour against a later change.

type th1hWorld struct {
	f      *fixture
	r      *Registry // the registry loaded from the over-limit saved bytes
	acting session.Session
	other  Device          // a second device, to endorse
	adder  session.Session // a stepped-up session to add a passkey
	filler string
}

// th1hOver builds a registry whose owners frame is exactly size bytes, saves
// it with encodeState, and loads those bytes into a new registry on the same
// sessions, as the package loads a saved file.
func th1hOver(t *testing.T, size int) *th1hWorld {
	t.Helper()
	f := setup(t)
	_, as := pbKeyDevice(t, f, 1, 8)
	other, _ := enroll(t, f, 2)
	_, ad := enroll(t, f, 3)
	ad = step(t, f, ad, 3, 1)
	th1aFill(t, f, size)
	// The fillers share credential ids and are not in the used ids; a saved
	// file needs them distinct and listed. Only the first two id bytes
	// change, so the frame size does not.
	n := 0
	f.r.with(func(s *registryState) {
		for id, d := range s.devices {
			if !strings.HasPrefix(id, "filler-") {
				continue
			}
			s.usedIDs[id] = true
			for i := range d.Passkeys {
				n++
				d.Passkeys[i].ID[0], d.Passkeys[i].ID[1] = byte(n>>8), byte(n)
			}
		}
	})
	var saved []byte
	f.r.with(func(s *registryState) { saved = encodeState(s.devices, s.usedIDs, s.killed) })
	r, e := New(Config{Sessions: f.sessions, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Now: f.clock.Now, Random: &seededReader{}, Saved: saved, Save: func([]byte) error { return nil }})
	if e != nil {
		t.Fatalf("over-limit state (%d bytes) refused: %v", size, e)
	}
	return &th1hWorld{f: f, r: r, acting: as, other: other, adder: ad, filler: "filler-1"}
}

func th1hOwnersSize(r *Registry) int {
	o := r.Owners()
	return len(agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &o}))
}

func th1hState(r *Registry) string {
	var b []byte
	r.with(func(s *registryState) { b = encodeState(s.devices, s.usedIDs, s.killed) })
	return string(b)
}

var th1hSizes = []struct {
	name string
	size int
}{
	{"over MaxFrame-4096", agentproto.MaxFrame - 4096 + 1},
	{"over MaxFrame", agentproto.MaxFrame + 1000},
}

// Coverage: an over-limit saved state loads.
func TestTH1HOverLimitStateLoads(t *testing.T) {
	for _, c := range th1hSizes {
		t.Run(c.name, func(t *testing.T) {
			w := th1hOver(t, c.size)
			if n := th1hOwnersSize(w.r); n != c.size {
				t.Fatalf("loaded owners frame is %d, want %d", n, c.size)
			}
		})
	}
}

// Coverage: a revoke from an over-limit state succeeds and shrinks the frame.
func TestTH1HRevokeFromOverLimitStateShrinksIt(t *testing.T) {
	for _, c := range th1hSizes {
		t.Run(c.name, func(t *testing.T) {
			w := th1hOver(t, c.size)
			before := th1hOwnersSize(w.r)
			if e := w.r.Revoke(w.acting.ID, w.filler); e != nil {
				t.Fatalf("revoke from an over-limit state: %v", e)
			}
			if after := th1hOwnersSize(w.r); after >= before {
				t.Fatalf("owners frame %d after revoke, was %d", after, before)
			}
		})
	}
}

// Coverage: growth from an over-limit state is refused with ErrOwnersLimit
// and leaves the saved bytes and the owners frame as they were.
func TestTH1HGrowthFromOverLimitStateRefused(t *testing.T) {
	grow := map[string]func(t *testing.T, w *th1hWorld) error{
		"endorse": func(t *testing.T, w *th1hWorld) error {
			return w.r.Endorse(w.acting.ID, w.other.ID, endorseKey(t, key(8), passkeyOwner(2)))
		},
		"add passkey": func(t *testing.T, w *th1hWorld) error {
			ch := challenge(t, w.r, Binding{SessionID: w.adder.ID}, Register)
			cd, ao := registration(4, ch)
			return w.r.AddPasskey(w.adder.ID, ch, cd, ao)
		},
	}
	for _, c := range th1hSizes {
		for name, call := range grow {
			t.Run(c.name+"/"+name, func(t *testing.T) {
				w := th1hOver(t, c.size)
				state, size := th1hState(w.r), th1hOwnersSize(w.r)
				if e := call(t, w); !errors.Is(e, ErrOwnersLimit) {
					t.Fatalf("growth from an over-limit state: %v, want ErrOwnersLimit", e)
				}
				if th1hState(w.r) != state || th1hOwnersSize(w.r) != size {
					t.Fatal("a refused growth changed the state")
				}
			})
		}
	}
}
