package api

import (
	"context"
	"testing"
	"time"
)

// Pass FT2, review 184 F1 and F2, the hub's control link to an agent, on a
// real loopback connection. A request written to the agent that completes is
// not progress (the kernel took it); it only lets the next ping wait up to the
// allowance.

func (a *API) setAllowance(allowance time.Duration) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pongAllowance = allowance
}

// ft2DeafAgent brings beta online on a link that takes requests off the wire
// but never answers a ping, then keeps sending it requests until it goes
// offline or limit passes. It reports how long beta stayed online.
func ft2DeafAgent(t *testing.T, every, within, allowance, limit time.Duration) (time.Duration, bool) {
	t.Helper()
	f := setup(t)
	f.api.setHeartbeat(every, within)
	f.api.setAllowance(allowance)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), limit+10*time.Second)
	defer cancel()
	fix3DrainingLink(t, ctx, newFakeAgent(t, server, "beta", k))
	if !fixOnline(f, "beta") {
		t.Fatal("the agent never came online")
	}
	start := time.Now()
	for time.Since(start) < limit {
		rctx, rcancel := context.WithTimeout(ctx, 20*time.Millisecond)
		_, _ = f.api.config.Agents.List(rctx, "beta")
		rcancel()
		if !fixOnline(f, "beta") {
			return time.Since(start), true
		}
		time.Sleep(30 * time.Millisecond)
	}
	return time.Since(start), false
}

// 184 F1: requests keep completing into the socket of an agent that answers
// no ping; it goes offline within one interval plus the pong timeout. (The
// allowance is the pong timeout here, so this measures only that writes are
// not progress.)
func TestFT2RequestsToADeafAgentDropTheLink(t *testing.T) {
	const every, within = 300 * time.Millisecond, 300 * time.Millisecond
	if d, ok := ft2DeafAgent(t, every, within, within, every+within+time.Second); !ok {
		t.Fatal("a deaf agent stayed online while requests were written to it")
	} else if d < every {
		t.Fatal("offline after", d)
	}
}

// 184 F2: while requests flow, the ping waits up to the allowance, and no
// longer.
func TestFT2RequestsGiveTheLinkTheAllowance(t *testing.T) {
	const every, within, allowance = 300 * time.Millisecond, 300 * time.Millisecond, 2 * time.Second
	d, ok := ft2DeafAgent(t, every, within, allowance, every+allowance+time.Second)
	if !ok {
		t.Fatal("a deaf agent stayed online past the allowance")
	}
	if d < allowance {
		t.Fatal("offline after", d, "before the allowance ran out")
	}
}
