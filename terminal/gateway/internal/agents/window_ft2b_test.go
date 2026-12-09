package agents

import (
	"bytes"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"

	"github.com/coder/websocket"
)

// Pass FT2b, review 198 F1, the agent leg: the hub acks the agent's stream
// bytes once the bridge has written them on to the phone (Delivered), in
// steps of at least 64 KiB, with the cumulative count; and an agent that
// sends more than 256 KiB beyond the hub's last ack ends the stream.

func nextAck(t *testing.T, conn *fakeStream) (agentproto.Frame, bool) {
	t.Helper()
	select {
	case f := <-conn.fromHub:
		if f.kind != websocket.MessageText {
			t.Fatal("binary frame to the agent", f)
		}
		a, err := agentproto.Decode(f.data)
		if err != nil || a.Type != "ack" {
			t.Fatalf("not an ack: %s", f.data)
		}
		return a, true
	case <-time.After(100 * time.Millisecond):
		return agentproto.Frame{}, false
	}
}

func TestFT2bStreamAcksWhatWasDelivered(t *testing.T) {
	conn := newFakeStream()
	s := fixStream(t, conn)
	steps := []struct {
		n    int
		want uint64 // 0: no ack yet
	}{
		{40 << 10, 0},
		{30 << 10, 70 << 10},
		{10, 0},
		{64<<10 - 11, 0},
		{1, 70<<10 + 64<<10},
		{256 << 10, 70<<10 + 64<<10 + 256<<10},
	}
	for _, st := range steps {
		s.Delivered(st.n)
		a, ok := nextAck(t, conn)
		if ok != (st.want != 0) || ok && a.Bytes != st.want {
			t.Fatalf("after %d more: ack %v %+v, want %d", st.n, ok, a, st.want)
		}
		if ok && !bytes.Equal(agentproto.Encode(a), agentproto.Encode(agentproto.Frame{Type: "ack", Bytes: st.want})) {
			t.Fatalf("ack frame %+v", a)
		}
	}
}

// An agent that runs more than 256 KiB ahead of the hub's acks ends the
// stream: the hub never holds more of its output than that.
func TestFT2bAgentOverrunningTheWindowEndsTheStream(t *testing.T) {
	conn := newFakeStream()
	s := fixStream(t, conn)
	read := func(n int) error {
		conn.toHub <- make([]byte, n)
		b := make([]byte, n)
		for got := 0; got < n; {
			m, err := s.Read(b[got:])
			if err != nil {
				return err
			}
			got += m
		}
		return nil
	}
	for range 4 {
		if err := read(64 << 10); err != nil {
			t.Fatal("within the window:", err)
		}
	}
	s.Delivered(64 << 10) // acked: 64 KiB more may come
	if _, ok := nextAck(t, conn); !ok {
		t.Fatal("no ack")
	}
	if err := read(64 << 10); err != nil {
		t.Fatal("within the window after an ack:", err)
	}
	conn.toHub <- []byte{0}
	if _, err := s.Read(make([]byte, 8)); err == nil {
		t.Fatal("an overrun was read")
	}
	select {
	case <-s.Done():
	case <-time.After(time.Second):
		t.Fatal("the stream stayed open")
	}
}
