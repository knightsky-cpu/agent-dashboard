//go:build darwin

package term

import (
	"encoding/binary"
	"errors"
	"syscall"
	"unsafe"
)

// 64-bit Darwin's public sys/sysctl.h and sys/proc.h ABI has 648-byte
// kinfo_proc records; extern_proc.p_stat and p_pid are at bytes 36 and 40.
// Decode only PIDs, then query current SID/PGID through standard syscalls.
const darwinProcessSize = 648

func darwinProcessIDs(data []byte) ([]int, error) {
	if len(data) == 0 || len(data)%darwinProcessSize != 0 {
		return nil, errors.New("truncated kern.proc record")
	}
	var ids []int
	for offset := 0; offset < len(data); offset += darwinProcessSize {
		pid := int(int32(binary.LittleEndian.Uint32(data[offset+40 : offset+44])))
		if pid > 0 && data[offset+36] != 5 {
			ids = append(ids, pid)
		} // SZOMB = 5
	}
	return ids, nil
}

func processTable() ([]byte, error) {
	mib := [4]int32{1, 14, 0, 0} // CTL_KERN, KERN_PROC, KERN_PROC_ALL
	for attempt := 0; attempt < 4; attempt++ {
		size := uintptr(0)
		_, _, errno := syscall.Syscall6(syscall.SYS___SYSCTL, uintptr(unsafe.Pointer(&mib[0])), 4, 0, uintptr(unsafe.Pointer(&size)), 0, 0)
		if errno != 0 {
			return nil, errno
		}
		if size > 64*1024*1024 {
			return nil, errors.New("process table exceeds bound")
		}
		data := make([]byte, int(size)+32*darwinProcessSize)
		size = uintptr(len(data))
		_, _, errno = syscall.Syscall6(syscall.SYS___SYSCTL, uintptr(unsafe.Pointer(&mib[0])), 4, uintptr(unsafe.Pointer(&data[0])), uintptr(unsafe.Pointer(&size)), 0, 0)
		if errno == syscall.ENOMEM {
			continue
		}
		if errno != 0 {
			return nil, errno
		}
		return data[:size], nil
	}
	return nil, errors.New("process table changed during enumeration")
}

func sessionProcesses(sid int) ([]sessionProcess, error) {
	data, err := processTable()
	if err != nil {
		return nil, err
	}
	ids, err := darwinProcessIDs(data)
	if err != nil {
		return nil, err
	}
	var members []sessionProcess
	for _, pid := range ids {
		session, err := syscall.Getsid(pid)
		if err == syscall.ESRCH {
			continue
		}
		if err != nil {
			return nil, err
		}
		if session != sid {
			continue
		}
		group, err := syscall.Getpgid(pid)
		if err == syscall.ESRCH {
			continue
		}
		if err != nil {
			return nil, err
		}
		members = append(members, sessionProcess{pid, group})
	}
	return members, nil
}
