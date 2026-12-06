//go:build linux

package pty

import (
	"os"
	"strconv"
	"syscall"
	"unsafe"
)

func openMaster() (*os.File, string, error) {
	file, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, "", err
	}
	var locked int32
	var number uint32
	err = ioctl(file.Fd(), syscall.TIOCSPTLCK, unsafe.Pointer(&locked))
	if err == nil {
		err = ioctl(file.Fd(), syscall.TIOCGPTN, unsafe.Pointer(&number))
	}
	if err != nil {
		file.Close()
		return nil, "", err
	}
	return file, "/dev/pts/" + strconv.FormatUint(uint64(number), 10), nil
}
