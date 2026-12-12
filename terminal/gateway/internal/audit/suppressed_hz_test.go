package audit

import (
	"encoding/json"
	"strings"
	"testing"
)

// HZ FT-178 F6 (M23): the audit_suppressed mark stands in for a line that the
// source's budget could not take, and it names nothing: no session, device or
// machine tag, whichever kind of line it replaces. The lines before it keep
// their tags.
func TestHZSuppressedMarkClearsEveryTag(t *testing.T) {
	for name, send := range map[string]func(l *Log){
		"session and device": func(l *Log) {
			_ = l.RecordFrom("203.0.113.9", StepUpRefused, "session-1", "device-1", RootRoute, DeviceRefused)
		},
		"machine": func(l *Log) {
			_ = l.RecordAgentFrom("203.0.113.9", AgentRefused, "beta", AgentConnectRoute, NoReason)
		},
	} {
		t.Run(name, func(t *testing.T) {
			l, out, _ := limitedLog(t)
			for i := 0; i < unauthenticatedBurst+3; i++ {
				send(l)
			}
			var tagged, marks int
			for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
				var e map[string]any
				if err := json.Unmarshal([]byte(line), &e); err != nil {
					t.Fatal(err, line)
				}
				_, s := e["session"]
				_, d := e["device"]
				_, a := e["agent"]
				if e["kind"] == "audit_suppressed" {
					marks++
					if s || d || a {
						t.Fatalf("the mark carries a tag: %s", line)
					}
					continue
				}
				if s || d || a {
					tagged++
				}
			}
			if marks != 1 || tagged != unauthenticatedBurst {
				t.Fatalf("marks=%d tagged=%d, want 1 and %d", marks, tagged, unauthenticatedBurst)
			}
		})
	}
}
