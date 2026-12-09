// Package liveness tells a heartbeat whether its peer has shown it is alive
// lately. Only what the peer sent is proof (review 184 F1): a frame read from
// it, or the pong to a ping. A completed write proves only that the local
// kernel buffer, or a proxy in between, took the bytes, so it never puts a
// ping off. A peer that sent nothing for a whole interval is pinged, and a
// failed ping ends it.
//
// While output is flowing to the peer (a data write to it completed within
// the last interval), its ping may wait up to Allowance for the pong, since
// the ping queues behind that output for a slow but healthy phone (review 184
// F2).
package liveness

import (
	"context"
	"errors"
	"sync/atomic"
	"time"
)

// Allowance is how long a ping may wait for its pong while output is flowing
// to the peer (review 184 F2).
const Allowance = 30 * time.Second

// epoch is the clock's zero. A Progress never marked counts as idle since then.
var epoch = time.Now()

// clock reads the time since epoch; a test may replace it.
var clock = func() time.Duration { return time.Since(epoch) }

// Progress records when the peer last sent something, and when a data write
// to it last completed. The zero value is ready, and safe for concurrent use.
type Progress struct {
	last  atomic.Int64 // nanoseconds after epoch: the peer last sent
	wrote atomic.Int64 // nanoseconds after epoch, plus one: a write last completed; 0 is never
}

// raise stores v unless a later value is already there (review 184 F3: two
// racing marks must never leave the earlier time).
func raise(a *atomic.Int64, v int64) {
	for {
		old := a.Load()
		if old >= v || a.CompareAndSwap(old, v) {
			return
		}
	}
}

// Mark records progress now: a frame was read from the peer, or a pong came.
func (p *Progress) Mark() { raise(&p.last, int64(clock())) }

// Wrote records that a data write to the peer completed. It is not progress.
func (p *Progress) Wrote() { raise(&p.wrote, int64(clock())+1) }

// Idle is how long ago the peer last sent something. It loads the mark before
// reading the clock, so a Mark meanwhile never makes it negative (review 184
// F3).
func (p *Progress) Idle() time.Duration {
	last := time.Duration(p.last.Load())
	idle := clock() - last
	if idle < 0 {
		return 0
	}
	return idle
}

// Flowing reports whether a data write to the peer completed within the last
// interval.
func (p *Progress) Flowing(every time.Duration) bool {
	wrote := p.wrote.Load()
	return wrote != 0 && clock()-time.Duration(wrote-1) < every
}

// wroteSinceProgress reports whether a data write completed at or after the
// peer's last progress: output queued since the peer last showed life.
func (p *Progress) wroteSinceProgress() bool {
	last := p.last.Load()
	wrote := p.wrote.Load()
	return wrote != 0 && wrote-1 >= last
}

// Quiet waits until a whole interval has passed with nothing from the peer
// and reports true, or reports false as soon as done closes. It always waits
// at least one interval. Each time it looks and finds progress in the last
// interval, it skips the ping and looks again one interval after that
// progress, so a peer that stops is pinged one interval after it last sent.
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

// Ping sends one heartbeat ping under parent and waits for its pong. The pong
// is progress. The pong may take within, or allowance when output is flowing
// to the peer as the ping starts (review 184 F2): a data write completed
// within the last interval, or since the peer's last progress, which is when
// the interval the heartbeat just waited out began (FT2b: the timer fires a
// little after one interval, and a result written right after the request it
// answers would otherwise just miss it).
//
// coder/websocket gives a ping's control write its own 5 s limit to take the
// socket's write lock, which a data write holds while the peer reads it.
// When that limit fails the ping while the allowance is still live and output
// is still flowing, Ping pings again, under the same deadline. The first
// failure after the deadline, and any other failure, is returned; late
// reports that the deadline had passed.
func (p *Progress) Ping(parent context.Context, ping func(context.Context) error, every, within, allowance time.Duration) (late bool, err error) {
	limit := within
	extended := allowance > within && (p.Flowing(every) || p.wroteSinceProgress())
	if extended {
		limit = allowance
	}
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	for {
		err = ping(ctx)
		if err == nil {
			p.Mark()
			return false, nil
		}
		if ctx.Err() != nil {
			return errors.Is(ctx.Err(), context.DeadlineExceeded) && parent.Err() == nil, err
		}
		// The deadline is live, so a deadline error is the library's own.
		if !extended || !errors.Is(err, context.DeadlineExceeded) || !p.Flowing(every) {
			return false, err
		}
	}
}

// PingQueued is Ping for a link with a window (FT2c, review 201 F1): the pong
// may take allowance whenever queued reports output written to the peer and
// not yet acked as the ping starts, because that output sits ahead of the
// ping. A lock timeout pings again, under the same deadline, while the
// allowance is in force and output is still unacked. Timing plays no part:
// a frame from the peer after the last write no longer hides the queue.
// The pong is progress; any other failure, or the deadline or parent
// ending, is returned at once.
func (p *Progress) PingQueued(parent context.Context, ping func(context.Context) error, within, allowance time.Duration, queued func() bool) error {
	limit := within
	extended := allowance > within && queued()
	if extended {
		limit = allowance
	}
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	for {
		err := ping(ctx)
		if err == nil {
			p.Mark()
			return nil
		}
		if ctx.Err() != nil || !extended || !errors.Is(err, context.DeadlineExceeded) || !queued() {
			return err
		}
	}
}
