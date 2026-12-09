package wsterm

import (
	"context"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F1, deterministic: a 256 KiB burst fills the window
// while the phone reads nothing; the phone types one key (a frame read, so
// progress, after the last write), pauses a moment and then reads at 128
// KiB/s, acking every 64 KiB. One interval after the key, the ping goes out behind the whole
// window. FT2b's timing rule saw no write within the interval and none since
// the key, and gave the ping only the pong timeout: the healthy phone was
// cut off. The window rule sees output unacked and gives the allowance.
func TestFT2cKeystrokeAfterABurstKeepsTheAllowance(t *testing.T) {
	terminal := &floodTerminal{total: 1 << 50}
	c := ft2bSocket(t, terminal, 4<<20, 500*time.Millisecond, 200*time.Millisecond, 5*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	time.Sleep(200 * time.Millisecond)
	if err := c.Write(ctx, websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	// The ping goes out at about 700 ms; the phone, paused a moment, reads
	// from 750 ms (its first ack would otherwise reopen the window and write
	// before the ping, which FT2b's rule happened to count).
	time.Sleep(550 * time.Millisecond)
	a := &ft2bAcker{c: c}
	const rate = 128 << 10
	start := time.Now()
	for time.Since(start) < 4*time.Second {
		if _, _, err := a.read(ctx); err != nil {
			t.Fatalf("closed after %d bytes in %v: %v", a.got, time.Since(start), err)
		}
		if wait := time.Until(start.Add(time.Duration(a.got) * time.Second / rate)); wait > 0 {
			time.Sleep(wait)
		}
	}
	if terminal.closed.Load() {
		t.Fatal("closed")
	}
}

// With nothing unacked there is nothing ahead of the ping, so a phone that
// has gone silent gets the pong timeout only, however long the allowance.
func TestFT2cNothingUnackedNoAllowance(t *testing.T) {
	terminal := newQuietTerminal()
	const every, within, allowance = 200 * time.Millisecond, 200 * time.Millisecond, 5 * time.Second
	c := ft2bSocket(t, terminal, 0, every, within, allowance) // never read: no pong
	_ = c
	select {
	case <-terminal.closed:
	case <-time.After(every + within + time.Second):
		t.Fatal("a silent phone with nothing unacked was given the allowance")
	}
}
