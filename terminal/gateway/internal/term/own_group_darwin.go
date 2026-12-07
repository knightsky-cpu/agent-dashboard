//go:build darwin

package term

import "syscall"

func signalOwnGroup(sid int, sig syscall.Signal) error {
	return syscall.Kill(-sid, sig)
}
