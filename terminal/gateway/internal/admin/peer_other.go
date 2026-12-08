//go:build !linux

package admin

import (
	"net"
	"os"
	"syscall"
)

// The standard library has no peer-credential call on this system. The
// socket's 0600 mode inside a 0700 folder owned by this user is the guard.
func peerUID(*net.UnixConn) (uint32, error) { return 0, errNoPeerCredentials }

func ownedByMe(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Getuid())
}
