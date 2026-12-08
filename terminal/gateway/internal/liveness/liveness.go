// Package liveness tells a heartbeat whether its peer has shown it is alive
// lately (review 181 F2). A socket or stream that delivered data in the last
// interval (a data write to the peer completed, or a frame was read from it)
// is alive and is not pinged: a ping queued behind a burst for a slow but
// healthy peer would be answered too late. Only a peer with no progress for a
// whole interval is pinged, and a failed ping still ends it.
package liveness

import (
	"sync/atomic"
	"time"
)

// epoch is the clock's zero. A Progress never marked counts as idle since then.
var epoch = time.Now()

// Progress records when the peer last delivered data. The zero value is
// ready, and safe for concurrent use.
type Progress struct {
	last atomic.Int64 // nanoseconds after epoch
}

// Mark records progress now: a data write to the peer completed, or a frame
// was read from it.
func (p *Progress) Mark() { p.last.Store(int64(time.Since(epoch))) }

// Idle is how long ago the last progress was.
func (p *Progress) Idle() time.Duration {
	return time.Since(epoch) - time.Duration(p.last.Load())
}

// Quiet waits until a whole interval has passed with no progress and reports
// true, or reports false as soon as done closes. It always waits at least one
// interval. Each time it looks and finds progress in the last interval, it
// skips the ping and looks again one interval after that progress, so a peer
// that stops is pinged one interval after its last progress.
func (p *Progress) Quiet(done <-chan struct{}, every time.Duration) bool {
	timer := time.NewTimer(every)
	defer timer.Stop()
	for {
		select {
		case <-done:
			return false
		case <-timer.C:
		}
		idle := p.Idle()
		if idle >= every {
			return true
		}
		timer.Reset(every - idle)
	}
}
