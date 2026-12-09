package wsterm

import (
	"bytes"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Pass FT2c, review 201 F7: a full output window holds back output only.
// Input and resizes still reach the terminal, so Ctrl-C works on a shell
// that floods a phone that has stopped acking.

type fullTerminal struct {
	floodTerminal
	input   chan []byte
	resizes chan [2]uint16
}

func (f *fullTerminal) Write(b []byte) (int, error) {
	f.input <- bytes.Clone(b)
	return len(b), nil
}

func (f *fullTerminal) Resize(rows, cols uint16) error {
	f.resizes <- [2]uint16{rows, cols}
	return nil
}

func TestFT2cInputAndResizePassAFullWindow(t *testing.T) {
	terminal := &fullTerminal{floodTerminal: floodTerminal{total: 1 << 50}, input: make(chan []byte, 8), resizes: make(chan [2]uint16, 8)}
	c := fix3Socket(t, terminal, 0, time.Hour, time.Hour)
	ctx := testContext(t)
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":24,"cols":80}`)); err != nil {
		t.Fatal(err)
	}
	// Read exactly one window, never acking: the hub sends no more.
	var got int64
	for got < Window {
		_, b, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		got += int64(len(b))
	}
	if got != Window {
		t.Fatalf("read %d, want exactly the window", got)
	}
	time.Sleep(200 * time.Millisecond)
	before := terminal.count.Load()
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","rows":30,"cols":90}`)); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte{3}); err != nil { // Ctrl-C
		t.Fatal(err)
	}
	for _, want := range [][2]uint16{{24, 80}, {30, 90}} {
		select {
		case r := <-terminal.resizes:
			if r != want {
				t.Fatalf("resize %v, want %v", r, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("a resize was held behind the full window")
		}
	}
	select {
	case b := <-terminal.input:
		if !bytes.Equal(b, []byte{3}) {
			t.Fatalf("input %v", b)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("input was held behind the full window")
	}
	// The window is still full: nothing more came out meanwhile.
	if n := terminal.count.Load(); n-before > maxMessage+outputRead {
		t.Fatalf("output went on with the window full: %d more read", n-before)
	}
}
