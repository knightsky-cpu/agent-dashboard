package term

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Linux kill(-sid, 0) includes unreaped zombies. Only positive evidence of
// zombie-only membership can override that successful probe. An empty scan
// may have missed a live fork, so it never establishes absence on its own.
func ownGroupProbeResult(sid int, probe error, stats []string, scanErr error) error {
	if probe != nil || scanErr != nil {
		return probe
	}
	zombies := false
	for _, stat := range stats {
		member, _, err := parseProcStat(stat, sid)
		if err != nil {
			return probe
		}
		if member.group != sid {
			continue
		}
		state := strings.Fields(stat[strings.LastIndex(stat, ") ")+2:])[0]
		if state != "Z" && state != "X" {
			return probe
		}
		zombies = true
	}
	if zombies {
		return syscall.ESRCH
	}
	return probe
}

func procGroupStats(root string) ([]string, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	var stats []string
	for _, entry := range entries {
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, entry.Name(), "stat"))
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
			continue
		}
		if err != nil {
			return nil, err
		}
		stats = append(stats, string(data))
	}
	return stats, nil
}
