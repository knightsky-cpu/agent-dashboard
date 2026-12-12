package api

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

// HZ H5-169 F4: agentAcceptedHook runs after the upgrade. The client's dial
// can only return once the 101 is written, so a hook that waits for the dial
// is released at once when it runs after the upgrade and times out when it
// runs before it.
func TestHZAgentAcceptedHookRunsAfterTheUpgrade(t *testing.T) {
	for _, path := range []string{"/agent/connect", "/agent/stream"} {
		t.Run(path, func(t *testing.T) {
			f := setup(t)
			server := listen(t, f)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			dialed := make(chan struct{})
			var ran, afterUpgrade atomic.Bool
			hook := func() {
				ran.Store(true)
				select {
				case <-dialed:
					afterUpgrade.Store(true)
				case <-time.After(2 * time.Second):
				}
			}
			agentAcceptedHook.Store(&hook)
			t.Cleanup(func() { agentAcceptedHook.Store(nil) })
			c, status := dialStatus(ctx, server, path)
			if status != 101 {
				t.Fatal(status)
			}
			defer c.CloseNow()
			close(dialed)
			// The challenge is written only after the hook returns.
			readChallenge(t, ctx, c)
			if !ran.Load() || !afterUpgrade.Load() {
				t.Fatalf("hook ran=%v afterUpgrade=%v", ran.Load(), afterUpgrade.Load())
			}
		})
	}
}
