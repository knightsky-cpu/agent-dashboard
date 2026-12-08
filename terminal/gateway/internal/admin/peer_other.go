//go:build !linux && !darwin

package admin

import "net"

// The standard library has no peer-credential call on this system, so every
// admin connection is refused here (the gateway runs on Linux and macOS).
func peerUID(*net.UnixConn) (uint32, error) { return 0, errNoPeerCredentials }
