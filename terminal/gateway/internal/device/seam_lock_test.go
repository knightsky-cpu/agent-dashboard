package device

import (
	"io"
	"sync"
	"testing"
	"time"
)

type observedReader struct {
	reader  io.Reader
	observe func()
}

func (r observedReader) Read(p []byte) (int, error) { r.observe(); return r.reader.Read(p) }

// Handshake at every clock/entropy seam, including those inside the session
// table at Create/Rotate/Revoke. Observing only sweep's first Now misses later
// escaped session calls. The structural sibling covers call-free split windows.
func TestRegistryLockCoversEveryBlockingSeam(t *testing.T) {
	for _, name := range []string{"bootstrap", "grant challenge", "assert challenge", "register challenge", "key challenge", "enroll", "step", "add passkey", "add key", "key step", "self revoke", "other revoke", "reset", "fresh"} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			operation := killOperation(t, f, name)
			entered := make(chan string)
			resume := make(chan struct{})
			abort := make(chan struct{})
			var stop sync.Once
			t.Cleanup(func() { stop.Do(func() { close(abort) }) })
			observe := func(seam string) {
				select {
				case entered <- seam:
				case <-abort:
					return
				}
				select {
				case <-resume:
				case <-abort:
				}
			}
			f.clock.observe = func() { observe("clock") }
			f.sessionRandom.observe = func() { observe("session entropy") }
			f.r.config.Random = observedReader{f.r.config.Random, func() { observe("registry entropy") }}
			done := make(chan struct{})
			go func() { defer close(done); operation() }()
			observations := 0
			for {
				select {
				case seam := <-entered:
					observations++
					if f.r.mu.TryLock() {
						f.r.mu.Unlock()
						// Always unblock the operation, including a broken mutant.
						t.Errorf("%s ran outside the registry lock", seam)
					}
					resume <- struct{}{}
				case <-done:
					if observations == 0 {
						t.Error("operation exercised no lock seam")
					}
					return
				case <-time.After(3 * time.Second):
					stop.Do(func() { close(abort) })
					wait(t, done)
					t.Fatal("seam handshake stalled")
				}
			}
		})
	}
}
