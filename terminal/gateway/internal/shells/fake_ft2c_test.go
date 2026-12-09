package shells

import (
	"strings"
)

// FT2c test fakes: tmux as the manager now asks it. list-sessions answers
// "<attached> <session id> <server pid> <name>"; each lab shell's id comes
// from show-options of its session id; set-option, kill-session and
// display-message name the session by its id; new-session -P prints the new
// session's id and the server's pid. The fake server's pid is fakePid.

const fakePid = "4242"

// fromFT2b turns list lines written in FT2b's form, "<attached> <session
// id> <id> <session id> <name>", into FT2c's lines and an id table keyed by
// session id. A line not in that form is kept as it is.
func fromFT2b(list string) (string, map[string]string) {
	ids := map[string]string{}
	lines := strings.Split(list, "\n")
	for i, line := range lines {
		f := strings.SplitN(line, " ", 3)
		if len(f) != 3 || !ValidSession(f[1]) {
			continue
		}
		cut := strings.LastIndex(f[2], " "+f[1]+" ")
		if cut < 0 {
			continue
		}
		ids[f[1]] = f[2][:cut]
		lines[i] = f[0] + " " + f[1] + " " + fakePid + " " + f[2][cut+len(f[1])+2:]
	}
	return strings.Join(lines, "\n"), ids
}

// answer answers one call from a fixed list (FT2c form) and an id table,
// which set-option updates; made is the session id new-session prints.
func answer(argv []string, list string, ids map[string]string, made string) ([]byte, bool) {
	switch argv[1] {
	case "list-sessions":
		return []byte(list), true
	case "show-options":
		if id := ids[argv[3]]; id != "" {
			return []byte(id + "\n"), true
		}
		return nil, true
	case "set-option":
		if argv[4] == idOption {
			ids[argv[3]] = argv[5]
		}
		return nil, true
	case "new-session":
		return []byte(made + " " + fakePid + "\n"), true
	case "display-message":
		for _, line := range strings.Split(list, "\n") {
			if f := strings.SplitN(line, " ", 4); len(f) == 4 && f[1] == argv[4] {
				return []byte(f[2] + " " + f[1] + " " + ids[f[1]] + "\n"), true
			}
		}
		return []byte(fakePid + " \n"), true // as tmux answers for a session it has not
	}
	return nil, false
}
