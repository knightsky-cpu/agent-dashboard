package agent

import (
	"strconv"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// Pass FT2b, review 198 F10 (surviving mutant M9a): the agent's over-cap
// "limit" answers are writes to the hub like any result, so they give the
// next ping the allowance. Every handler slot is held (tmux never answers),
// so only "limit" answers are written.
func TestFT2bLimitAnswersGiveTheAllowance(t *testing.T) {
	const every, within, allowance = 300 * time.Millisecond, 300 * time.Millisecond, 2 * time.Second
	h, peers := h5tPeerHub(t)
	r := runAgent(t, h, func(c *Config) { c.PingInterval, c.PingTimeout, c.PingAllowance = every, within, allowance })
	gate := make(chan struct{})
	r.tmux.mu.Lock()
	r.tmux.gate = gate
	r.tmux.mu.Unlock()
	t.Cleanup(func() { close(gate) }) // before the agent stops: its handlers return
	p := waitFor(t, peers, "raw peer")
	p.mu.Lock()
	p.pong = false
	p.mu.Unlock()
	sent := time.Now()
	for i := 0; i < maxHandlers+8; i++ {
		if err := h5tWriteFrame(p.raw, 1, agentproto.Encode(agentproto.Frame{Type: "list", ID: "r" + strconv.Itoa(i)})); err != nil {
			t.Fatal(err)
		}
	}
	for time.Since(sent) < every+allowance+time.Second {
		if h5tLogged(r, "did not answer a ping") {
			if d := time.Since(sent); d < allowance {
				t.Fatal("dropped after", d, "before the allowance ran out")
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the link outlived the allowance")
}
