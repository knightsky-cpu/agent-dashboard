package api

import (
	"strings"
)

// FT2c test fakes: tmux as the shells manager now asks it (list with the
// name last and the server's pid, ids by show-options of each session id,
// everything else by session id, new-session -P, display-message to verify).

const fakePid = "4242"

// namesTmux answers one call for a machine whose shells are names, each
// with session id ft2bSid(name) and id "id-of-"+name. It returns the output
// and the names after the call.
func namesTmux(a []string, names []string) ([]byte, []string) {
	nameOf := func(sid string) string {
		for _, n := range names {
			if ft2bSid(n) == sid {
				return n
			}
		}
		return ""
	}
	switch a[1] {
	case "list-sessions":
		lines := make([]string, len(names))
		for i, n := range names {
			lines[i] = "0 " + ft2bSid(n) + " " + fakePid + " " + n
		}
		return []byte(strings.Join(lines, "\n")), names
	case "show-options":
		if n := nameOf(a[3]); n != "" {
			return []byte("id-of-" + n + "\n"), names
		}
		return nil, names
	case "new-session":
		names = append(names, a[4])
		return []byte(ft2bSid(a[4]) + " " + fakePid + "\n"), names
	case "kill-session":
		for i, n := range names {
			if ft2bSid(n) == a[3] {
				return nil, append(names[:i:i], names[i+1:]...)
			}
		}
	case "display-message":
		if n := nameOf(a[4]); n != "" {
			return []byte(fakePid + " " + a[4] + " id-of-" + n + "\n"), names
		}
		return []byte(fakePid + " \n"), names
	}
	return nil, names
}
