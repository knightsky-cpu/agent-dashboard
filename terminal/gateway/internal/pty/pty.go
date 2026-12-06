// Package pty owns a master/slave pseudo-terminal pair.
package pty

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

type Pair struct {
	Master *os.File
	Slave  *os.File
}

// Control holds a descriptor reference without Fd's switch to blocking mode.
// This also prevents Close/reuse from changing the ioctl's target.
func ioctl(file *os.File, request uintptr, argument unsafe.Pointer) error {
	raw, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var ioctlErr error
	err = raw.Control(func(fd uintptr) {
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, request, uintptr(argument))
		if errno != 0 {
			ioctlErr = errno
		}
	})
	return errors.Join(err, ioctlErr)
}

func Open() (*Pair, error) {
	master, name, err := openMaster()
	if err != nil {
		return nil, err
	}
	slave, err := os.OpenFile(name, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		master.Close()
		return nil, err
	}
	return &Pair{Master: master, Slave: slave}, nil
}

func (p *Pair) Close() error {
	return errors.Join(p.Master.Close(), p.Slave.Close())
}

type windowSize struct {
	Rows, Cols, X, Y uint16
}

func (p *Pair) Resize(rows, cols uint16) error {
	if rows == 0 || cols == 0 {
		return errors.New("terminal dimensions must be positive")
	}
	size := windowSize{Rows: rows, Cols: cols}
	return ioctl(p.Master, syscall.TIOCSWINSZ, unsafe.Pointer(&size))
}

func (p *Pair) Size() (rows, cols uint16, err error) {
	var size windowSize
	err = ioctl(p.Master, syscall.TIOCGWINSZ, unsafe.Pointer(&size))
	return size.Rows, size.Cols, err
}

// ForegroundGroup identifies the job currently owning the terminal, which can
// differ from the shell's group when job control is enabled.
func (p *Pair) ForegroundGroup() (int, error) {
	var group int32
	err := ioctl(p.Master, syscall.TIOCGPGRP, unsafe.Pointer(&group))
	return int(group), err
}
