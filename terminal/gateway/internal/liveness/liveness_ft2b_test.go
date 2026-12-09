package liveness

import (
	"context"
	"testing"
	"time"
)

// Pass FT2b: tests for review 198's surviving mutants in this package (F5,
// F6, F7). Written after the code: each was checked to fail against its
// mutant.

// 198 F5 (M5): an answered ping is progress, recorded at once.
func TestFT2bAnsweredPingMarksProgress(t *testing.T) {
	var p Progress
	f := &ft2Ping{results: []func(context.Context) error{ok}}
	if _, err := p.Ping(context.Background(), f.ping, time.Hour, time.Second, 30*time.Second); err != nil {
		t.Fatal(err)
	}
	if p.last.Load() == 0 {
		t.Fatal("the pong was not recorded")
	}
}

// 198 F6 (M2a): Idle loads the mark before reading the clock. A Mark that
// lands while Idle reads the clock must not count; read the other way round,
// the clamp would hide it as an idle time of zero.
func TestFT2bIdleIsMeasuredFromTheMarkItLoaded(t *testing.T) {
	var p Progress
	p.Mark()
	time.Sleep(20 * time.Millisecond)
	ft2Clock(t, func(now time.Duration) { p.last.Store(int64(now + time.Second)) })
	if idle := p.Idle(); idle < 20*time.Millisecond {
		t.Fatal("idle", idle)
	}
}

// 198 F7 (M26): with no allowance in force (allowance not above the pong
// timeout), a lock timeout ends the ping at once even while writes complete.
func TestFT2bNoRetryWithoutTheAllowance(t *testing.T) {
	var p Progress
	p.Wrote()
	f := &ft2Ping{results: []func(context.Context) error{lockTimeout, ok}}
	if _, err := p.Ping(context.Background(), f.ping, time.Hour, time.Second, time.Second); err == nil || len(f.deadlines) != 1 {
		t.Fatal(err, len(f.deadlines))
	}
	// Output that starts flowing during a ping that began without it does
	// not earn a retry either.
	var q Progress
	late := func(ctx context.Context) error { q.Wrote(); return lockTimeout(ctx) }
	f = &ft2Ping{results: []func(context.Context) error{late, ok}}
	if _, err := q.Ping(context.Background(), f.ping, time.Hour, time.Second, 30*time.Second); err == nil || len(f.deadlines) != 1 {
		t.Fatal(err, len(f.deadlines))
	}
}

// The interval the heartbeat just waited out began at the peer's last
// progress. A write that completed after that progress is output queued since
// the peer last showed life, so the ping gets the allowance even when the
// timer fired a little later than one interval after that write (on the
// agent's control link a result is written right after the request it
// answers, which is the last progress).
func TestFT2bWriteAfterTheLastProgressGivesTheAllowance(t *testing.T) {
	var p Progress
	var now time.Duration
	saved := clock
	clock = func() time.Duration { return now }
	t.Cleanup(func() { clock = saved })
	now = time.Hour
	p.Mark()
	now += time.Microsecond
	p.Wrote()
	now += 100 * time.Millisecond // the timer fired late: the write is older than every
	f := &ft2Ping{results: []func(context.Context) error{ok}}
	if _, err := p.Ping(context.Background(), f.ping, 50*time.Millisecond, time.Second, 30*time.Second); err != nil {
		t.Fatal(err)
	}
	if f.deadlines[0] < 29*time.Second {
		t.Fatal("no allowance for a write after the last progress", f.deadlines[0])
	}
	// A write before the last progress, older than the interval, gives none.
	var q Progress
	now = 2 * time.Hour
	q.Wrote()
	now += time.Microsecond
	q.Mark()
	now += 100 * time.Millisecond
	f = &ft2Ping{results: []func(context.Context) error{ok}}
	if _, err := q.Ping(context.Background(), f.ping, 50*time.Millisecond, time.Second, 30*time.Second); err != nil {
		t.Fatal(err)
	}
	if f.deadlines[0] > 2*time.Second {
		t.Fatal("allowance for a write before the last progress", f.deadlines[0])
	}
}
