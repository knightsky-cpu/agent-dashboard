//go:build linux && (amd64 || arm64 || riscv64 || loong64 || ppc64le || s390x)

package term

import (
	"syscall"
	"unsafe"
)

func jobControlIgnored(sig syscall.Signal) (bool, error) {
	// Linux's kernel sigaction begins with the handler pointer. The kernel
	// signal mask is 64 bits on the supported 64-bit targets.
	var action [4]uintptr
	_, _, errno := syscall.RawSyscall6(syscall.SYS_RT_SIGACTION, uintptr(sig), 0, uintptr(unsafe.Pointer(&action[0])), 8, 0, 0)
	if errno != 0 {
		return false, errno
	}
	return action[0] == 1, nil // SIG_IGN
}
