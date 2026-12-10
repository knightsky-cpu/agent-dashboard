// Package admin is the gateway's local control door: a Unix socket in the
// state folder that only the gateway's own user can open. It is how the owner
// gets a first-enrollment code, and it is never reachable over the network.
package admin

import (
	"bufio"
	"errors"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
	"agentdashboard/terminal/gateway/internal/device"
)

// Commands are the only actions the socket can run.
type Commands struct {
	Bootstrap func() (string, error)
	Kill      func() error
	ClearKill func() error
	Reset     func() error
	Status    func() string
	// Terminal agents (T4).
	AgentCode   func() (string, error)
	Agents      func() []string
	AgentRemove func(string) error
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
	maxReply    = 64 << 10
	connTimeout = 5 * time.Second
)

// errorReplies are the only replies the client reads as failures. A reply
// line is never one of these otherwise: agent lines end in online or offline.
var errorReplies = map[string]bool{"error forbidden": true, "error bad request": true, "error unavailable": true, "error unknown command": true, "error not found": true, "error not_saved": true}

var errNoPeerCredentials = errors.New("peer credentials unavailable")

func allowed(peer, self uint32) bool { return peer == self }

// readPeer is peerUID and adminOwner is os.Getuid; tests replace them to
// prove refusals.
var (
	readPeer   = peerUID
	adminOwner = os.Getuid
)

// ownedByMe reports whether info belongs to this user (the gateway runs on
// Linux and macOS; both have Stat_t).
func ownedByMe(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(adminOwner())
}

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
		return saved(commands.Kill())
	case "clear-kill":
		if commands.ClearKill == nil {
			return "error unavailable"
		}
		return saved(commands.ClearKill())
	case "reset":
		if commands.Reset == nil {
			return "error unavailable"
		}
		return saved(commands.Reset())
	case "status":
		if commands.Status == nil {
			return "error unavailable"
		}
		return commands.Status()
	case "agent-code":
		if commands.AgentCode == nil {
			return "error unavailable"
		}
		code, err := commands.AgentCode()
		if err != nil {
			return "error unavailable"
		}
		return code
	case "agents":
		if commands.Agents == nil {
			return "error unavailable"
		}
		lines := commands.Agents()
		if len(lines) == 0 {
			return "none"
		}
		return strings.Join(lines, "\n")
	}
	// agent-remove NAME: exactly one space, then a valid machine name.
	if name, ok := strings.CutPrefix(command, "agent-remove "); ok && !strings.Contains(name, " ") && name != "" {
		if !agentproto.ValidMachine(name) {
			return "error bad request"
		}
		if commands.AgentRemove == nil {
			return "error unavailable"
		}
		// Only an agent the registry does not know is "not found"; a removal
		// that could not be saved (the agent stays) is "unavailable".
		switch err := commands.AgentRemove(name); {
		case err == nil:
			return "ok"
		case errors.Is(err, agents.ErrNotFound):
			return "error not found"
		case errors.Is(err, agents.ErrBadRequest):
			return "error bad request"
		default:
			return "error unavailable"
		}
	}
	return "error unknown command"
}

// saved is the reply to kill, clear-kill and reset: a change that took effect
// but could not be saved says so (DS1); any other failure is unavailable.
func saved(err error) string {
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, device.ErrNotSaved):
		return "error not_saved"
	default:
		return "error unavailable"
	}
}

// Client sends one command and returns the reply: one line, or one line per
// item for a listing.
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
	// The server writes its reply and closes the connection.
	data, err := io.ReadAll(io.LimitReader(c, maxReply+1))
	if err != nil {
		return "", err
	}
	return readReply(data)
}

// readReply checks a whole reply. Only an exact error reply is a failure: a
// listing line that merely starts with "error" (an agent named so) is not.
func readReply(data []byte) (string, error) {
	if len(data) > maxReply || len(data) == 0 || data[len(data)-1] != '\n' {
		return "", errors.New("admin: bad reply")
	}
	reply := strings.TrimSpace(string(data))
	if errorReplies[reply] {
		return "", errors.New(reply)
	}
	return reply, nil
}
