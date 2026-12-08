package agents

import (
	"bytes"
	"errors"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// Audit fix gateway-3: a finish that does not name the pending enrollment's
// challenge leaves that enrollment alone, so anyone with the hub's Origin
// cannot wipe a real agent's enrollment between its two steps. A finish that
// names it still uses it up, right or wrong.
func TestFixStrayFinishKeepsThePendingEnrollment(t *testing.T) {
	r, _, _ := newRegistry(t, Config{})
	k := newKey(t)
	code, _ := r.NewCode()
	ch, err := r.BeginEnroll(code, "beta", agentproto.MarshalPublic(&k.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	other := bytes.Clone(ch)
	other[0] ^= 1
	for _, stray := range [][]byte{{0}, other, append(bytes.Clone(ch), 0)} {
		if err := r.FinishEnroll(stray, []byte("junk")); !errors.Is(err, ErrForbidden) {
			t.Fatal("stray finish", err)
		}
	}
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, "beta", ch, "")); err != nil {
		t.Fatal("the real enrollment was wiped:", err)
	}
	if len(r.Machines()) != 1 {
		t.Fatal(r.Machines())
	}
}
