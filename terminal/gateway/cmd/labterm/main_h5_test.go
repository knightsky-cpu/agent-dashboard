package main

import (
	"testing"
)

// Review 145 F5: a machine name may start with "-", so agent-remove takes "--"
// before it. Without "--" such a name is still refused as a likely flag.
func TestH5AgentRemoveAcceptsDoubleDash(t *testing.T) {
	for _, c := range []struct {
		args []string
		cmd  string
	}{
		{[]string{"agent-remove", "--", "-beta"}, "agent-remove -beta"},
		{[]string{"agent-remove", "--", "-beta", "--state-dir", "/s"}, "agent-remove -beta"},
		{[]string{"agent-remove", "--", "beta"}, "agent-remove beta"},
		{[]string{"agent-remove", "--", "--"}, "agent-remove --"},
	} {
		cmd, dir, err := parseAdmin(c.args)
		if err != nil || cmd != c.cmd || !(dir == "/s" || len(c.args) < 5) {
			t.Fatal(c.args, cmd, dir, err)
		}
	}
	for _, bad := range [][]string{
		{"agent-remove", "-beta"},
		{"agent-remove", "--"},
		{"agent-remove", "--", "a/b"},
		{"agent-remove", "--", "-beta", "gamma"},
		{"agent-remove", "--", "--", "-beta"},
	} {
		if cmd, _, err := parseAdmin(bad); err == nil {
			t.Fatal("accepted", bad, cmd)
		}
	}
}
