//go:build linux

package term

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
)

func sessionProcesses(sid int) ([]sessionProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var members []sessionProcess
	for _, entry := range entries {
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
			continue
		}
		if err != nil {
			return nil, err
		}
		member, match, err := parseProcStat(string(data), sid)
		if err != nil {
			return nil, err
		}
		if match {
			members = append(members, member)
		}
	}
	return members, nil
}
