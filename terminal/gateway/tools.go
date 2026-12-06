//go:build tools

// Package gateway pins the terminal gateway's one third-party dependency so
// that `go mod vendor` keeps it; the gateway code imports it directly.
package gateway

import _ "github.com/coder/websocket"
