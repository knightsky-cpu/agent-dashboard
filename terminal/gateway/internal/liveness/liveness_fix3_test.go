package liveness

import (
	"testing"
	"time"
)

// Coverage for review 181 F2's rule; the behaviour is tested on real sockets
// in wsterm, agents, api and agent.

func TestQuietAfterAWholeIntervalWithoutProgress(t *testing.T) {
	var p Progress
	start := time.Now()
	if !p.Quiet(make(chan struct{}), 30*time.Millisecond) {
		t.Fatal("not quiet")
	}
	if d := time.Since(start); d < 30*time.Millisecond {
		t.Fatal("quiet after", d)
	}
}

func TestProgressPutsThePingOff(t *testing.T) {
	var p Progress
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				p.Mark()
			}
		}
	}()
	quiet := make(chan time.Time, 1)
	go func() { p.Quiet(make(chan struct{}), 50*time.Millisecond); quiet <- time.Now() }()
	select {
	case <-quiet:
		t.Fatal("quiet while progress went on")
	case <-time.After(300 * time.Millisecond):
	}
	stopped := time.Now()
	close(stop)
	select {
	case at := <-quiet:
		// One interval after the last progress, never before it.
		if d := at.Sub(stopped); d < 40*time.Millisecond || d > time.Second {
			t.Fatal("quiet", d, "after the progress stopped")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("never quiet after the progress stopped")
	}
}

func TestQuietEndsWhenDone(t *testing.T) {
	var p Progress
	done := make(chan struct{})
	close(done)
	if p.Quiet(done, time.Hour) {
		t.Fatal("quiet after done")
	}
}

func TestIdle(t *testing.T) {
	var p Progress
	p.Mark()
	if idle := p.Idle(); idle < 0 || idle > time.Second {
		t.Fatal("idle", idle)
	}
	time.Sleep(20 * time.Millisecond)
	if idle := p.Idle(); idle < 20*time.Millisecond {
		t.Fatal("idle", idle)
	}
}
