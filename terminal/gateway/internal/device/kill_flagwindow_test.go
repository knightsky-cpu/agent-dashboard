package device

import (
	"bytes"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

type flagPause struct {
	armed            atomic.Bool
	entered, release chan struct{}
	reason           string
}

func (p *flagPause) Write(b []byte) (int, error) {
	var e struct{ Kind, Reason string }
	if err := json.Unmarshal(b, &e); err != nil {
		return 0, err
	}
	if e.Kind == "kill_switch" && e.Reason == p.reason && p.armed.CompareAndSwap(true, false) {
		close(p.entered)
		<-p.release
	}
	return len(b), nil
}

// Session auditing pauses the exact window between the two killed flags. The
// active flag must reject before any operation attempts the held session lock.
func TestBothKillFlagWindowsFailClosed(t *testing.T) {
	for _, phase := range []string{"killed", "cleared"} {
		for _, name := range []string{"bootstrap", "grant challenge", "assert challenge", "register challenge", "key challenge", "enroll", "step", "add passkey", "add key", "key step", "self revoke", "other revoke", "reset", "fresh"} {
			t.Run(phase+"/"+name, func(t *testing.T) {
				p := &flagPause{entered: make(chan struct{}), release: make(chan struct{}), reason: phase}
				defer close(p.release)
				log, e := audit.New(p, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
				if e != nil {
					t.Fatal(e)
				}
				f := setupAudited(t, log)
				operation := killOperation(t, f, name)
				if phase == "cleared" {
					f.r.Kill()
				}
				p.armed.Store(true)
				controlDone := make(chan struct{})
				go func() {
					defer close(controlDone)
					if phase == "killed" {
						f.r.Kill()
					} else {
						f.r.ClearKill()
					}
				}()
				wait(t, p.entered)
				operationDone := make(chan struct{})
				go func() { defer close(operationDone); operation() }()
				select {
				case <-operationDone:
				case <-time.After(2 * time.Second):
					t.Fatal("registry tried session call in flag window")
				}
				p.armed.Store(false)
				// release is closed by the defer, then the control completes; the test's
				// cleanup waits for it so no goroutine outlives the fixture.
				t.Cleanup(func() { wait(t, controlDone) })
			})
		}
	}
}
