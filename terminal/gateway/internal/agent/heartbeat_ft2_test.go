package agent

import (
	"context"
	"strconv"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/shells"
)

// Pass FT2, review 184 F1, F2 and F6, the agent's own control heartbeat on a
// real loopback connection. Only what the hub sent is progress (a frame read
// from it, or a pong); a result the agent wrote that completed is not, but it
// lets the next ping wait up to the allowance.

// ft2SlowResults runs an agent whose tmux takes step for each command, so the
// results of requests sent together are written one step apart (the shells
// manager runs one command at a time). The hub sends n list requests at once
// and answers no ping. It reports how long after the requests the agent
// dropped the link.
func ft2SlowResults(t *testing.T, n int, step, every, within, allowance, limit time.Duration) (time.Duration, bool) {
	t.Helper()
	h, peers := h5tPeerHub(t)
	slow, err := shells.New(shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(ctx context.Context, argv []string, _ string) ([]byte, error) {
		select {
		case <-time.After(step):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return nil, nil // no tmux server: an empty list
	}})
	if err != nil {
		t.Fatal(err)
	}
	r := runAgent(t, h, func(c *Config) {
		c.PingInterval, c.PingTimeout, c.PingAllowance = every, within, allowance
		c.Shells = slow
	})
	p := waitFor(t, peers, "raw peer")
	p.mu.Lock()
	p.pong = false
	p.mu.Unlock()
	sent := time.Now()
	for i := 0; i < n; i++ {
		if err := h5tWriteFrame(p.raw, 1, agentproto.Encode(agentproto.Frame{Type: "list", ID: "r" + strconv.Itoa(i)})); err != nil {
			t.Fatal(err)
		}
	}
	for time.Since(sent) < limit {
		if h5tLogged(r, "did not answer a ping") {
			return time.Since(sent), true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(sent), false
}

// 184 F1 and F6: results written over 2 s to a hub that answers no ping once
// put the ping off until the last of them. The hub's requests are its last
// progress; the link drops one interval plus the pong timeout after them.
// (The allowance is the pong timeout here, so this measures only that a
// result write is not progress.)
func TestFT2ResultWritesAreNotProgress(t *testing.T) {
	const every, within = 300 * time.Millisecond, 300 * time.Millisecond
	d, ok := ft2SlowResults(t, 8, 250*time.Millisecond, every, within, within, every+within+time.Second)
	if !ok {
		t.Fatal("the link outlived the hub's last request while results were written")
	}
	if d < every {
		t.Fatal("dropped after", d)
	}
}

// 184 F2 and F6: a completed result write is flowing output, so the ping
// waits up to the allowance, and no longer.
func TestFT2ResultWritesGiveTheAllowance(t *testing.T) {
	const every, within, allowance = 300 * time.Millisecond, 300 * time.Millisecond, 2 * time.Second
	d, ok := ft2SlowResults(t, 8, 100*time.Millisecond, every, within, allowance, every+allowance+time.Second)
	if !ok {
		t.Fatal("the link outlived the allowance")
	}
	if d < allowance {
		t.Fatal("dropped after", d, "before the allowance ran out")
	}
}

// The allowance is 30 s when not set.
func TestFT2DefaultAllowance(t *testing.T) {
	a, err := New(Config{Hub: "https://hub.invalid", Machine: "alpha", Key: newKey(t)})
	if err != nil {
		t.Fatal(err)
	}
	if a.config.PingAllowance != 30*time.Second {
		t.Fatal(a.config.PingAllowance)
	}
}

// FT2, terminal-web-5: the agent's list results carry each shell's id, the
// same id each time, and a create result carries the new shell's id
// (shellId), which the next list shows for it.
func TestFT2AgentAnswersWithShellIDs(t *testing.T) {
	h := startHub(t)
	r := runAgent(t, h, nil)
	hc := waitFor(t, h.controls, "control connection")
	ask := func(f agentproto.Frame) agentproto.Frame {
		t.Helper()
		send(t, hc, f)
		got := receive(t, hc)
		if got.Type != "result" || got.ID != f.ID || got.Error != "" {
			t.Fatalf("answer to %+v: %+v", f, got)
		}
		return got
	}
	made := ask(agentproto.Frame{Type: "create", ID: "c1"})
	if made.Name != "lab-term-1" || !shells.ValidID(made.ShellID) {
		t.Fatalf("create %+v", made)
	}
	for _, id := range []string{"l1", "l2"} {
		list := ask(agentproto.Frame{Type: "list", ID: id})
		if len(list.Shells) != 1 || list.Shells[0].Name != "lab-term-1" || list.Shells[0].ID != made.ShellID || list.ShellID != "" {
			t.Fatalf("list %+v, made %+v", list, made)
		}
	}
	again := ask(agentproto.Frame{Type: "create", ID: "c2"})
	if again.ShellID == made.ShellID || !shells.ValidID(again.ShellID) {
		t.Fatalf("second create %+v", again)
	}
	r.tmux.mu.Lock()
	stored := r.tmux.ids["lab-term-1"]
	r.tmux.mu.Unlock()
	if stored != made.ShellID {
		t.Fatal("the id is not stored on the session", stored)
	}
}
