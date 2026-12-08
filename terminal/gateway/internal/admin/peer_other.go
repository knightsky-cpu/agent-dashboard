//go:build !linux && !darwin

package admin

import (
	"net"
	"os"
	"syscall"
)

// The standard library has no peer-credential call on this system, so every
// admin connection is refused here (the gateway runs on Linux and macOS).
func peerUID(*net.UnixConn) (uint32, error) { return 0, errNoPeerCredentials }

func ownedByMe(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Getuid())
}
