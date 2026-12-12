package main

import (
	"errors"
	"strings"
	"testing"
)

func serveArgsHZX(extra ...string) []string {
	return append([]string{"--listen", "127.0.0.1:8796", "--host", "alpha.invalid", "--state-dir", "/s"}, extra...)
}

func withHostnameHZX(t *testing.T, name string, err error) {
	t.Helper()
	old := hostName
	hostName = func() (string, error) { return name, err }
	t.Cleanup(func() { hostName = old })
}

// H5-OLD-machine: a default machine name taken from the host name must fit the
// page's tab-key pattern (1 to 24 letters, digits and hyphens).
func TestHZXDefaultMachineFromHostnameFitsTheTabKeyPattern(t *testing.T) {
	for _, c := range []struct{ host, want string }{
		{"alpha", "alpha"},
		{"alpha.example.invalid", "alpha"},
		{"Alpha-1.local", "Alpha-1"},
		{strings.Repeat("a", 30), strings.Repeat("a", 24)},
		{strings.Repeat("a", 30) + ".example.invalid", strings.Repeat("a", 24)},
		{"my_host", "myhost"},
		{"AZaz09-!@[`{:/", "AZaz09-"},
	} {
		withHostnameHZX(t, c.host, nil)
		got, err := parseServe(serveArgsHZX())
		if err != nil || got.machine != c.want {
			t.Fatal(c.host, got.machine, err)
		}
	}
}

func TestHZXDefaultMachineRefusedWhenHostnameCannotBeNormalised(t *testing.T) {
	for _, c := range []struct {
		host string
		err  error
	}{{"", nil}, {"...", nil}, {"___", nil}, {"", errors.New("no host name")}} {
		withHostnameHZX(t, c.host, c.err)
		if got, err := parseServe(serveArgsHZX()); err == nil {
			t.Fatal("accepted", c.host, got.machine)
		}
	}
}

func TestHZXExplicitMachineMustFitTheTabKeyPattern(t *testing.T) {
	withHostnameHZX(t, "alpha", nil)
	for _, bad := range []string{"host.example", strings.Repeat("a", 25), "a b", "a/b", "é"} {
		if got, err := parseServe(serveArgsHZX("--machine", bad)); err == nil {
			t.Fatal("accepted", bad, got.machine)
		}
	}
	for _, good := range []string{"Alpha", "a", "-beta", strings.Repeat("a", 24), "a-1"} {
		if got, err := parseServe(serveArgsHZX("--machine", good)); err != nil || got.machine != good {
			t.Fatal(good, got.machine, err)
		}
	}
}
