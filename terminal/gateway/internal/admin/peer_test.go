package admin

import (
	"bufio"
	"errors"
	"net"
	"os"
	"syscall"
	"testing"
)

func unixPair(t *testing.T) (*net.UnixConn, *net.UnixConn) {
	t.Helper()
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	conn := func(fd int) *net.UnixConn {
		f := os.NewFile(uintptr(fd), "pair")
		defer f.Close()
		c, err := net.FileConn(f)
		if err != nil {
			t.Fatal(err)
		}
		return c.(*net.UnixConn)
	}
	return conn(fds[0]), conn(fds[1])
}

// Review 128 F6: the kernel's peer credentials are read on macOS as well as
// Linux, the two systems the gateway runs on.
func TestPeerUIDOnSupportedSystems(t *testing.T) {
	a, b := unixPair(t)
	defer a.Close()
	defer b.Close()
	uid, err := peerUID(a)
	if err != nil || uid != uint32(os.Getuid()) {
		t.Fatalf("peer uid %d: %v", uid, err)
	}
}

// Review 128 F6: a connection whose peer cannot be identified is refused.
func TestUnknownPeerIsRefused(t *testing.T) {
	saved := readPeer
	defer func() { readPeer = saved }()
	for _, failure := range []error{errNoPeerCredentials, errors.New("read failed")} {
		readPeer = func(*net.UnixConn) (uint32, error) { return 0, failure }
		a, b := unixPair(t)
		ran := false
		go (&Server{}).handle(a, Commands{Status: func() string { ran = true; return "status" }}, uint32(os.Getuid()))
		_, _ = b.Write([]byte("status\n"))
		line, _ := bufio.NewReader(b).ReadString('\n')
		b.Close()
		if line != "error forbidden\n" || ran {
			t.Fatalf("%v: %q ran=%v", failure, line, ran)
		}
	}
}
