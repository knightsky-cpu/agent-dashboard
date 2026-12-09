package agents

import (
	"strings"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// ft2cShell is a whole FT2c binding for the older tests that named a shell
// by its name and session id only: a fixed id and server pid.
func ft2cShell(name, session string) agentproto.Shell {
	return agentproto.Shell{Name: name, Session: session, ID: "id-of-" + name + strings.Repeat("x", 4), Server: "4242"}
}
