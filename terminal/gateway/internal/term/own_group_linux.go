//go:build linux

package term

import "syscall"

func signalOwnGroup(sid int, sig syscall.Signal) error {
	err := syscall.Kill(-sid, sig)
	if sig != 0 || err != nil {
		return err
	}
	stats, scanErr := procGroupStats("/proc")
	return ownGroupProbeResult(sid, err, stats, scanErr)
}
