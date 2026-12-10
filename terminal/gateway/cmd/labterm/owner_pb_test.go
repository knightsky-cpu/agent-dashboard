package main

import (
	"context"
	"io"
	"os"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// PB item 7: labterm admin agents shows each agent's pinned owner set, as
// its hello reported it: owner=<n>:<8 hex>, unpinned, or - while offline.
func TestPBAgentsLineShowsOwner(t *testing.T) {
	dir := t.TempDir()
	os.Chmod(dir, 0o700)
	reg, err := openAgents(dir, "https://hub.invalid", "hub", nil, nil, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	c := agentCommands(reg, func() error { return nil })
	connect := func(machine string) func(string) {
		k := agentKey(t)
		code, _ := reg.NewCode()
		ch, err := reg.BeginEnroll(code, machine, agentproto.MarshalPublic(&k.PublicKey))
		if err != nil {
			t.Fatal(err)
		}
		m, _ := agentproto.Message(agentproto.Enroll, "https://hub.invalid", machine, ch, "")
		sig, _ := agentproto.Sign(k, m)
		if err := reg.FinishEnroll(ch, sig); err != nil {
			t.Fatal(err)
		}
		return func(owner string) {
			ch := make([]byte, 32)
			m, _ := agentproto.Message(agentproto.Connect, "https://hub.invalid", machine, ch, "")
			sig, _ := agentproto.Sign(k, m)
			l, err := reg.Connect(machine, ch, sig, func(context.Context, []byte) error { return nil }, nil)
			if err != nil {
				t.Fatal(err)
			}
			l.SetOwner(owner)
			t.Cleanup(l.Close)
		}
	}
	beta, gamma := connect("beta"), connect("gamma")
	connect("delta")
	beta("2:0123abcd")
	gamma("")
	if got := strings.Join(c.Agents(), "|"); got != "beta online owner=2:0123abcd|delta offline owner=-|gamma online owner=unpinned" {
		t.Fatal(got)
	}
}
