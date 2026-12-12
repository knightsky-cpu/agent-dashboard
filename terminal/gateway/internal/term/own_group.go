package term

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// errOwnGroupZombieOnly reports that the kernel probe succeeded but the /proc
// scan saw only zombie members. It is evidence, not proof of absence: the scan
// is not atomic, so a live member forked after the directory listing is never
// seen. It deliberately does not wrap ESRCH.
var errOwnGroupZombieOnly = errors.New("own group holds only zombies")

// Linux kill(-sid, 0) includes unreaped zombies. Positive evidence of
// zombie-only membership is reported as errOwnGroupZombieOnly, never as ESRCH:
// the scan lists /proc and then reads each entry, so a live member forked in
// between is invisible. An empty scan likewise establishes nothing. Only the
// caller, after its own SIGKILL, may treat the sentinel as absence.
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
		return errOwnGroupZombieOnly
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
