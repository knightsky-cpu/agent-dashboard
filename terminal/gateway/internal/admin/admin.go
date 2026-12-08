// Package admin is the gateway's local control door: a Unix socket in the
// state folder that only the gateway's own user can open. It is how the owner
// gets a first-enrollment code, and it is never reachable over the network.
package admin

import (
	"bufio"
	"errors"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Commands are the only actions the socket can run.
type Commands struct {
	Bootstrap func() (string, error)
	Kill      func()
	ClearKill func()
	Reset     func() error
	Status    func() string
}

type Server struct {
	path     string
	listener *net.UnixListener
	once     sync.Once
	done     chan struct{}
	err      error
}

const (
	maxLine     = 64
	connTimeout = 5 * time.Second
)

var errNoPeerCredentials = errors.New("peer credentials unavailable")

func allowed(peer, self uint32) bool { return peer == self }

// readPeer is peerUID; tests replace it to prove refusals.
var readPeer = peerUID

// Serve listens on path. Its folder must be owned by this user and closed to
// everyone else (0700), and an existing file there is replaced only if it is a
// socket left by an earlier run.
func Serve(path string, commands Commands) (*Server, error) {
	dir, err := os.Lstat(filepath.Dir(path))
	if err != nil || !dir.IsDir() || dir.Mode().Perm()&0o077 != 0 || !ownedByMe(dir) {
		return nil, errors.New("admin folder must be a 0700 directory owned by this user")
	}
	if old, err := os.Lstat(path); err == nil {
		if old.Mode().Type() != fs.ModeSocket {
			return nil, errors.New("admin path exists and is not a socket")
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(true)
	if err := os.Chmod(path, 0o600); err != nil {
		listener.Close()
		return nil, err
	}
	s := &Server{path: path, listener: listener, done: make(chan struct{})}
	go s.loop(commands)
	return s, nil
}

func (s *Server) Close() error {
	s.once.Do(func() {
		s.err = s.listener.Close()
		<-s.done
	})
	return s.err
}

func (s *Server) loop(commands Commands) {
	defer close(s.done)
	self := uint32(os.Getuid())
	for {
		c, err := s.listener.AcceptUnix()
		if err != nil {
			return
		}
		s.handle(c, commands, self)
	}
}

// One connection is served at a time, which keeps commands strictly ordered.
func (s *Server) handle(c *net.UnixConn, commands Commands, self uint32) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(connTimeout))
	// A peer the kernel cannot identify is refused, never assumed to be us.
	if uid, err := readPeer(c); err != nil || !allowed(uid, self) {
		_, _ = c.Write([]byte("error forbidden\n"))
		return
	}
	line, err := bufio.NewReaderSize(c, maxLine+2).ReadSlice('\n')
	if err != nil || len(line) > maxLine+1 {
		_, _ = c.Write([]byte("error bad request\n"))
		return
	}
	_, _ = c.Write([]byte(run(commands, strings.TrimSpace(string(line))) + "\n"))
}

func run(commands Commands, command string) string {
	switch command {
	case "bootstrap":
		if commands.Bootstrap == nil {
			return "error unavailable"
		}
		code, err := commands.Bootstrap()
		if err != nil {
			return "error unavailable"
		}
		return code
	case "kill":
		if commands.Kill == nil {
			return "error unavailable"
		}
		commands.Kill()
		return "ok"
	case "clear-kill":
		if commands.ClearKill == nil {
			return "error unavailable"
		}
		commands.ClearKill()
		return "ok"
	case "reset":
		if commands.Reset == nil || commands.Reset() != nil {
			return "error unavailable"
		}
		return "ok"
	case "status":
		if commands.Status == nil {
			return "error unavailable"
		}
		return commands.Status()
	}
	return "error unknown command"
}

// Client sends one command and returns the one-line reply.
func Client(path, command string) (string, error) {
	c, err := net.DialTimeout("unix", path, connTimeout)
	if err != nil {
		return "", err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(connTimeout))
	if _, err := c.Write([]byte(command + "\n")); err != nil {
		return "", err
	}
	reply, err := bufio.NewReaderSize(c, 256).ReadString('\n')
	if err != nil {
		return "", err
	}
	reply = strings.TrimSpace(reply)
	if strings.HasPrefix(reply, "error") {
		return "", errors.New(reply)
	}
	return reply, nil
}
