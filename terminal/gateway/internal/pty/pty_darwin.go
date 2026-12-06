//go:build darwin

package pty

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

func openMaster() (*os.File, string, error) {
	file, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, "", err
	}
	fail := func(err error) (*os.File, string, error) {
		file.Close()
		return nil, "", err
	}
	for _, request := range []uintptr{syscall.TIOCPTYGRANT, syscall.TIOCPTYUNLK} {
		if err := ioctl(file.Fd(), request, nil); err != nil {
			return fail(err)
		}
	}
	var name [128]byte
	if err := ioctl(file.Fd(), syscall.TIOCPTYGNAME, unsafe.Pointer(&name[0])); err != nil {
		return fail(err)
	}
	for index, value := range name {
		if value == 0 {
			return file, string(name[:index]), nil
		}
	}
	return fail(errors.New("PTY name is not terminated"))
}
