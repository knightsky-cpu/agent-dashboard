package pty

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
)

// A missing or unusable PTY must fail here, rather than being skipped.
func TestOpenPair(t *testing.T) {
	pair, err := Open()
	if err != nil {
		t.Fatalf("open PTY: %v", err)
	}
	defer pair.Close()
	if pair.Master == nil || pair.Slave == nil {
		t.Fatal("both ends of the PTY are required")
	}
	if pair.Master == pair.Slave {
		t.Fatal("master and slave must be distinct descriptors")
	}
}

func TestMasterCloseInterruptsPendingIO(t *testing.T) {
	for _, operation := range []string{"read", "write"} {
		t.Run(operation, func(t *testing.T) {
			pair, err := Open()
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { pair.Close() })
			if err := pair.Resize(24, 80); err != nil {
				t.Fatal(err)
			}
			if _, _, err := pair.Size(); err != nil {
				t.Fatal(err)
			}
			_, _ = pair.ForegroundGroup()
			if operation == "write" {
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				command := exec.CommandContext(ctx, "stty", "raw", "-echo")
				command.Stdin = pair.Slave
				if err := command.Run(); err != nil {
					t.Fatal(err)
				}
			}
			// Keeping the slave open prevents EOF, and not reading it fills
			// its input queue. Cleanup closes it even on an assertion failure.
			started := make(chan struct{})
			done := make(chan error, 1)
			go func() {
				close(started)
				if operation == "read" {
					_, err := pair.Master.Read(make([]byte, 1))
					done <- err
				} else {
					_, err := pair.Master.Write(make([]byte, 8*1024*1024))
					done <- err
				}
			}()
			<-started
			select {
			case err := <-done:
				t.Fatalf("operation did not block: %v", err)
			case <-time.After(50 * time.Millisecond):
			}
			if err := pair.Master.Close(); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if !errors.Is(err, os.ErrClosed) {
					t.Fatalf("interrupted operation: %v", err)
				}
			case <-time.After(500 * time.Millisecond):
				t.Fatal("master close did not interrupt pending I/O")
			}
		})
	}
}

func TestMasterRemainsNonblocking(t *testing.T) {
	pair, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	defer pair.Close()
	check := func() {
		t.Helper()
		raw, err := pair.Master.SyscallConn()
		if err != nil {
			t.Fatal(err)
		}
		var flags uintptr
		var errno syscall.Errno
		if err := raw.Control(func(fd uintptr) { flags, _, errno = syscall.Syscall(syscall.SYS_FCNTL, fd, syscall.F_GETFL, 0) }); err != nil {
			t.Fatal(err)
		}
		if errno != 0 {
			t.Fatal(errno)
		}
		if flags&syscall.O_NONBLOCK == 0 {
			t.Fatal("master left Go's poller: O_NONBLOCK is absent")
		}
	}
	check()
	if err := pair.Resize(24, 80); err != nil {
		t.Fatal(err)
	}
	check()
	if _, _, err := pair.Size(); err != nil {
		t.Fatal(err)
	}
	check()
	_, _ = pair.ForegroundGroup()
	check()
}

func TestWindowSize(t *testing.T) {
	pair, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	defer pair.Close()
	for _, want := range [][2]uint16{{24, 80}, {57, 132}} {
		if err := pair.Resize(want[0], want[1]); err != nil {
			t.Fatal(err)
		}
		rows, cols, err := pair.Size()
		if err != nil || rows != want[0] || cols != want[1] {
			t.Fatalf("window = %d,%d,%v; want %v", rows, cols, err, want)
		}
	}
	for _, invalid := range [][2]uint16{{0, 80}, {24, 0}} {
		if err := pair.Resize(invalid[0], invalid[1]); err == nil {
			t.Fatal("accepted an empty window")
		}
	}
	pair.Master.Close()
	if err := pair.Resize(24, 80); err == nil {
		t.Fatal("resize on a closed PTY succeeded")
	}
	if _, _, err := pair.Size(); err == nil {
		t.Fatal("size on a closed PTY succeeded")
	}
}
