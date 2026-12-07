//go:build darwin

package term

import (
	"syscall"
	"unsafe"
)

func jobControlIgnored(sig syscall.Signal) (bool, error) {
	// Darwin sigaction begins with the handler pointer. The storage also
	// accommodates its mask and flags; a nil action only queries it.
	var action [4]uintptr
	_, _, errno := syscall.RawSyscall(syscall.SYS_SIGACTION, uintptr(sig), 0, uintptr(unsafe.Pointer(&action[0])))
	if errno != 0 {
		return false, errno
	}
	return action[0] == 1, nil // SIG_IGN
}
