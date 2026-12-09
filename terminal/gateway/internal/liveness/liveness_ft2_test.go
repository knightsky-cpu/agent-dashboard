package liveness

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

// Pass FT2: review 184 F1 to F3. Progress is only what the peer sent (a
// frame read from it, or a pong); a completed write is never progress, but it
// gives the next ping a longer allowance while output is flowing.

// ft2Clock replaces the clock for one test; hook runs inside each reading.
func ft2Clock(t *testing.T, hook func(now time.Duration)) {
	t.Helper()
	saved := clock
	clock = func() time.Duration {
		now := saved()
		if hook != nil {
			hook(now)
		}
		return now
	}
	t.Cleanup(func() { clock = saved })
}

// 184 F3: a Mark that lands between Idle's reading of the clock and its load
// of last made Idle negative. Idle loads last first, and is never negative.
func TestFT2IdleLoadsLastBeforeTheClock(t *testing.T) {
	var p Progress
	p.Mark()
	ft2Clock(t, func(now time.Duration) { p.last.Store(int64(now + time.Second)) })
	if idle := p.Idle(); idle < 0 {
		t.Fatal("idle", idle)
	}
}

func TestFT2IdleIsNeverNegative(t *testing.T) {
	var p Progress
	p.last.Store(int64(clock() + time.Hour))
	if idle := p.Idle(); idle != 0 {
		t.Fatal("idle", idle)
	}
}

// 184 F3: two Marks racing could store the earlier time last. Mark keeps the
// maximum.
func TestFT2MarkKeepsTheMaximum(t *testing.T) {
	var p Progress
	var later int64
	ft2Clock(t, func(now time.Duration) {
		if later == 0 {
			later = int64(now + time.Hour)
			p.last.Store(later)
		}
	})
	p.Mark()
	if got := p.last.Load(); got != later {
		t.Fatalf("last %d, want the later mark %d", got, later)
	}
}

func TestFT2WroteKeepsTheMaximum(t *testing.T) {
	var p Progress
	var later int64
	ft2Clock(t, func(now time.Duration) {
		if later == 0 {
			later = int64(now + time.Hour)
			p.wrote.Store(later)
		}
	})
	p.Wrote()
	if got := p.wrote.Load(); got != later {
		t.Fatalf("wrote %d, want the later write %d", got, later)
	}
}

// 184 F1: a completed write is not progress. A peer that only takes output
// is still pinged one interval after it last sent anything.
func TestFT2WriteIsNotProgress(t *testing.T) {
	var p Progress
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				p.Wrote()
			}
		}
	}()
	start := time.Now()
	// FT2b (review 198 F12): give up after 2 s, so a regression fails fast
	// instead of hanging until the test binary's timeout.
	giveUp := make(chan struct{})
	timer := time.AfterFunc(2*time.Second, func() { close(giveUp) })
	defer timer.Stop()
	if !p.Quiet(giveUp, 50*time.Millisecond) {
		t.Fatal("writes put the ping off: not quiet within 2 s")
	}
	if d := time.Since(start); d > time.Second {
		t.Fatal("writes put the ping off for", d)
	}
}

func TestFT2FlowingAfterAWrite(t *testing.T) {
	var p Progress
	if p.Flowing(time.Hour) {
		t.Fatal("a peer never written to is flowing")
	}
	p.Wrote()
	if !p.Flowing(time.Hour) {
		t.Fatal("not flowing just after a write")
	}
	time.Sleep(30 * time.Millisecond)
	if p.Flowing(20 * time.Millisecond) {
		t.Fatal("flowing an interval after the last write")
	}
	p.Mark()
	if p.Flowing(20 * time.Millisecond) {
		t.Fatal("a frame read from the peer is not a write")
	}
}

// ft2Ping records each attempt's deadline and answers from results in turn.
type ft2Ping struct {
	results   []func(context.Context) error
	deadlines []time.Duration
}

func (f *ft2Ping) ping(ctx context.Context) error {
	d, _ := ctx.Deadline()
	f.deadlines = append(f.deadlines, time.Until(d))
	n := len(f.deadlines) - 1
	if n >= len(f.results) {
		return errors.New("unexpected ping")
	}
	return f.results[n](ctx)
}

func ok(context.Context) error { return nil }

// lockTimeout is the library's own 5 s control-write timer failing while the
// heartbeat's deadline is still live.
func lockTimeout(context.Context) error {
	return fmt.Errorf("failed to ping: failed to write control frame opPing: failed to acquire lock: %w", context.DeadlineExceeded)
}

func waitPong(ctx context.Context) error {
	<-ctx.Done()
	return fmt.Errorf("failed to ping: failed to wait for pong: %w", ctx.Err())
}

func TestFT2PingAnsweredIsProgress(t *testing.T) {
	var p Progress
	f := &ft2Ping{results: []func(context.Context) error{ok}}
	if late, err := p.Ping(context.Background(), f.ping, time.Hour, time.Second, 30*time.Second); err != nil || late {
		t.Fatal(late, err)
	}
	if p.Idle() > time.Second {
		t.Fatal("a pong was not progress", p.Idle())
	}
}

// 184 F2: the normal pong timeout when no output went to the peer in the
// last interval; the allowance when it did.
func TestFT2PingDeadline(t *testing.T) {
	var p Progress
	f := &ft2Ping{results: []func(context.Context) error{ok, ok}}
	if _, err := p.Ping(context.Background(), f.ping, time.Hour, 2*time.Second, 30*time.Second); err != nil {
		t.Fatal(err)
	}
	p.Wrote()
	if _, err := p.Ping(context.Background(), f.ping, time.Hour, 2*time.Second, 30*time.Second); err != nil {
		t.Fatal(err)
	}
	if d := f.deadlines[0]; d > 2*time.Second || d < time.Second {
		t.Fatal("quiet peer's deadline", d)
	}
	if d := f.deadlines[1]; d > 30*time.Second || d < 29*time.Second {
		t.Fatal("flowing peer's deadline", d)
	}
}

func TestFT2PingDeadlineAfterAnOldWrite(t *testing.T) {
	var p Progress
	p.Wrote()
	// FT2b: the peer showed life after the write; a write since its last
	// progress would get the allowance (liveness_ft2b_test.go).
	time.Sleep(time.Millisecond)
	p.Mark()
	time.Sleep(30 * time.Millisecond)
	f := &ft2Ping{results: []func(context.Context) error{ok}}
	if _, err := p.Ping(context.Background(), f.ping, 20*time.Millisecond, 2*time.Second, 30*time.Second); err != nil {
		t.Fatal(err)
	}
	if d := f.deadlines[0]; d > 2*time.Second {
		t.Fatal("a write older than the interval gave the allowance", d)
	}
}

// 184 F2: the library's control-write lock timeout while the allowance is
// live and output is still flowing pings again.
func TestFT2LockTimeoutWhileFlowingPingsAgain(t *testing.T) {
	var p Progress
	p.Wrote()
	f := &ft2Ping{results: []func(context.Context) error{lockTimeout, lockTimeout, ok}}
	late, err := p.Ping(context.Background(), f.ping, time.Hour, time.Second, 30*time.Second)
	if err != nil || late || len(f.deadlines) != 3 {
		t.Fatal(late, err, len(f.deadlines))
	}
	// One deadline covers every attempt.
	if f.deadlines[2] > f.deadlines[0] {
		t.Fatal("a retry got a fresh deadline", f.deadlines)
	}
}

// ...but not when output stopped flowing: a write that waits on a peer that
// stopped reading completes nothing, and the first failure ends it.
func TestFT2LockTimeoutWithoutFlowEnds(t *testing.T) {
	var p Progress
	f := &ft2Ping{results: []func(context.Context) error{lockTimeout, ok}}
	if late, err := p.Ping(context.Background(), f.ping, time.Hour, time.Second, 30*time.Second); err == nil || late || len(f.deadlines) != 1 {
		t.Fatal(late, err, len(f.deadlines))
	}
	p.Wrote()
	time.Sleep(30 * time.Millisecond)
	f = &ft2Ping{results: []func(context.Context) error{lockTimeout, ok}}
	// The write is older than the interval by the time the attempt fails.
	if _, err := p.Ping(context.Background(), f.ping, 20*time.Millisecond, time.Second, 30*time.Second); err == nil || len(f.deadlines) != 1 {
		t.Fatal(err, len(f.deadlines))
	}
}

func TestFT2LockTimeoutStopsFlowingEnds(t *testing.T) {
	var p Progress
	p.Wrote()
	stale := func(ctx context.Context) error {
		time.Sleep(40 * time.Millisecond) // no write completes meanwhile
		return lockTimeout(ctx)
	}
	f := &ft2Ping{results: []func(context.Context) error{stale, ok}}
	if _, err := p.Ping(context.Background(), f.ping, 20*time.Millisecond, time.Second, 30*time.Second); err == nil || len(f.deadlines) != 1 {
		t.Fatal(err, len(f.deadlines))
	}
}

// Any other failure ends it at once, allowance or not.
func TestFT2OtherFailureEnds(t *testing.T) {
	var p Progress
	p.Wrote()
	closed := func(context.Context) error { return errors.New("failed to ping: use of closed network connection") }
	f := &ft2Ping{results: []func(context.Context) error{closed, ok}}
	if late, err := p.Ping(context.Background(), f.ping, time.Hour, time.Second, 30*time.Second); err == nil || late || len(f.deadlines) != 1 {
		t.Fatal(late, err, len(f.deadlines))
	}
}

// The first failure after the deadline ends it, and reports late.
func TestFT2FailureAfterTheDeadlineEnds(t *testing.T) {
	var p Progress
	p.Wrote()
	f := &ft2Ping{results: []func(context.Context) error{waitPong, ok}}
	start := time.Now()
	late, err := p.Ping(context.Background(), f.ping, time.Hour, 10*time.Millisecond, 50*time.Millisecond)
	if err == nil || !late || len(f.deadlines) != 1 {
		t.Fatal(late, err, len(f.deadlines))
	}
	if d := time.Since(start); d < 50*time.Millisecond || d > time.Second {
		t.Fatal("ended after", d)
	}
	f = &ft2Ping{results: []func(context.Context) error{func(ctx context.Context) error { <-ctx.Done(); return lockTimeout(ctx) }, ok}}
	if late, err := p.Ping(context.Background(), f.ping, time.Hour, 10*time.Millisecond, 50*time.Millisecond); err == nil || !late || len(f.deadlines) != 1 {
		t.Fatal(late, err, len(f.deadlines))
	}
}

// A parent that ends (the stream stopping) ends the ping, not late.
func TestFT2ParentEndsThePing(t *testing.T) {
	var p Progress
	p.Wrote()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	f := &ft2Ping{results: []func(context.Context) error{waitPong, ok}}
	if late, err := p.Ping(ctx, f.ping, time.Hour, time.Second, 30*time.Second); err == nil || late || len(f.deadlines) != 1 {
		t.Fatal(late, err, len(f.deadlines))
	}
}

// A ping that is not answered is not progress.
func TestFT2FailedPingIsNotProgress(t *testing.T) {
	var p Progress
	f := &ft2Ping{results: []func(context.Context) error{waitPong}}
	if _, err := p.Ping(context.Background(), f.ping, time.Hour, 10*time.Millisecond, 10*time.Millisecond); err == nil {
		t.Fatal("no error")
	}
	if p.last.Load() != 0 {
		t.Fatal("a failed ping marked progress")
	}
}
