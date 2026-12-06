package term

import (
	"errors"
	"strconv"
	"strings"
)

type sessionProcess struct{ pid, group int }

// Linux comm may contain spaces and closing parentheses: the last ") "
// separates it from the numeric fields. Zombies have no runnable job left.
func parseProcStat(stat string, wantedSession int) (sessionProcess, bool, error) {
	end := strings.LastIndex(stat, ") ")
	open := strings.IndexByte(stat, '(')
	if open < 0 || end < open {
		return sessionProcess{}, false, errors.New("malformed process stat")
	}
	pid, err := strconv.Atoi(strings.TrimSpace(stat[:open]))
	if err != nil {
		return sessionProcess{}, false, err
	}
	fields := strings.Fields(stat[end+2:])
	if len(fields) < 4 {
		return sessionProcess{}, false, errors.New("short process stat")
	}
	group, err := strconv.Atoi(fields[2])
	if err != nil {
		return sessionProcess{}, false, err
	}
	sid, err := strconv.Atoi(fields[3])
	if err != nil {
		return sessionProcess{}, false, err
	}
	live := fields[0] != "Z" && fields[0] != "X"
	return sessionProcess{pid, group}, sid == wantedSession && live, nil
}
