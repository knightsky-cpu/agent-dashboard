package liveness

import (
	"context"
	"errors"
	"testing"
	"time"
)

// Pass FT2c, review 201 F1: on a link with a window, the allowance follows
// the window, not timing: whenever output is unacked as the ping starts, it
// sits ahead of the ping, so the pong may take the allowance. Retries follow
// the same condition.

// The review's race: a frame from the peer (Mark) after the last write, and
// no write within the interval, while output is still unacked.
func TestFT2cUnackedOutputGivesTheAllowance(t *testing.T) {
	var p Progress
	p.Wrote()
	time.Sleep(5 * time.Millisecond)
	p.Mark() // a keystroke, an ack or a pong after the last write
	before := p.last.Load()
	time.Sleep(30 * time.Millisecond)
	f := &ft2Ping{results: []func(context.Context) error{ok}}
	if err := p.PingQueued(context.Background(), f.ping, time.Second, 30*time.Second, func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	if f.deadlines[0] < 29*time.Second {
		t.Fatal("no allowance with output unacked", f.deadlines[0])
	}
	if p.last.Load() <= before {
		t.Fatal("the pong was not progress")
	}
}

// Nothing unacked: the normal pong timeout, however recent the writes.
func TestFT2cNothingUnackedNoAllowance(t *testing.T) {
	var p Progress
	p.Wrote()
	f := &ft2Ping{results: []func(context.Context) error{ok}}
	if err := p.PingQueued(context.Background(), f.ping, time.Second, 30*time.Second, func() bool { return false }); err != nil {
		t.Fatal(err)
	}
	if f.deadlines[0] > time.Second {
		t.Fatal("allowance with nothing unacked", f.deadlines[0])
	}
}

// A lock timeout while output is still unacked pings again under the same
// deadline; once nothing is unacked, or without the allowance, it ends.
func TestFT2cRetriesFollowTheWindow(t *testing.T) {
	var p Progress
	unacked := true
	f := &ft2Ping{results: []func(context.Context) error{lockTimeout, lockTimeout, ok}}
	if err := p.PingQueued(context.Background(), f.ping, time.Second, 30*time.Second, func() bool { return unacked }); err != nil || len(f.deadlines) != 3 {
		t.Fatal(err, len(f.deadlines))
	}
	if f.deadlines[2] > f.deadlines[0] {
		t.Fatal("a retry got a fresh deadline")
	}
	drained := func(ctx context.Context) error { unacked = false; return lockTimeout(ctx) }
	unacked = true
	f = &ft2Ping{results: []func(context.Context) error{drained, ok}}
	if err := p.PingQueued(context.Background(), f.ping, time.Second, 30*time.Second, func() bool { return unacked }); err == nil || len(f.deadlines) != 1 {
		t.Fatal("retried with nothing unacked", err, len(f.deadlines))
	}
	unacked = true
	f = &ft2Ping{results: []func(context.Context) error{lockTimeout, ok}}
	if err := p.PingQueued(context.Background(), f.ping, time.Second, time.Second, func() bool { return unacked }); err == nil || len(f.deadlines) != 1 {
		t.Fatal("retried without the allowance", err, len(f.deadlines))
	}
}

// A pong later than the deadline, or a parent that ends, fails the ping.
func TestFT2cPongDeadlineAndParent(t *testing.T) {
	var p Progress
	f := &ft2Ping{results: []func(context.Context) error{waitPong}}
	start := time.Now()
	if err := p.PingQueued(context.Background(), f.ping, 10*time.Millisecond, 50*time.Millisecond, func() bool { return true }); err == nil {
		t.Fatal("no pong, no error")
	}
	if d := time.Since(start); d < 40*time.Millisecond || d > time.Second {
		t.Fatal("waited", d)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	f = &ft2Ping{results: []func(context.Context) error{waitPong}}
	if err := p.PingQueued(ctx, f.ping, time.Second, 30*time.Second, func() bool { return true }); err == nil {
		t.Fatal("an ended parent, no error")
	}
	if p.last.Load() != 0 {
		t.Fatal("a failed ping was progress")
	}
}

// Any failure but the library's lock timeout ends the ping at once, even
// with the allowance in force and output unacked.
func TestFT2cOtherFailuresEndAtOnce(t *testing.T) {
	var p Progress
	broken := errors.New("the transport broke")
	f := &ft2Ping{results: []func(context.Context) error{func(context.Context) error { return broken }, ok}}
	start := time.Now()
	if err := p.PingQueued(context.Background(), f.ping, 10*time.Millisecond, 5*time.Second, func() bool { return true }); !errors.Is(err, broken) || len(f.deadlines) != 1 {
		t.Fatal(err, len(f.deadlines))
	}
	if d := time.Since(start); d > time.Second {
		t.Fatal("waited", d)
	}
}

// A lock timeout that comes as the deadline itself passes ends the ping: the
// deadline is never retried past.
func TestFT2cNoRetryPastTheDeadline(t *testing.T) {
	var p Progress
	atDeadline := func(ctx context.Context) error {
		<-ctx.Done()
		return lockTimeout(ctx)
	}
	f := &ft2Ping{results: []func(context.Context) error{atDeadline, ok}}
	if err := p.PingQueued(context.Background(), f.ping, 10*time.Millisecond, 50*time.Millisecond, func() bool { return true }); err == nil || len(f.deadlines) != 1 {
		t.Fatal(err, len(f.deadlines))
	}
}
