package api

import (
	"context"
	"errors"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"

	"github.com/coder/websocket"
)

// Audit fix gateway-1: the hub pings each agent socket and drops one whose
// pong is late, as a normal disconnect would. A library socket that is never
// read never answers a ping, while its TCP connection stays open: that is a
// peer gone quiet (machine asleep, network cut without a FIN or RST).

const (
	fixPingEvery  = 50 * time.Millisecond
	fixPongWithin = 150 * time.Millisecond
)

func fixOnline(f *fixture, machine string) bool {
	for _, m := range f.api.config.Agents.Machines() {
		if m.Name == machine {
			return m.Online
		}
	}
	return false
}

// fixQuietLink completes /agent/connect and then never reads the link again.
func fixQuietLink(t *testing.T, ctx context.Context, a *fakeAgent) *websocket.Conn {
	t.Helper()
	c, err := a.handshake(ctx, "/agent/connect", a.hello)
	if err != nil {
		t.Fatal(err)
	}
	kind, data, err := c.Read(ctx)
	if f, e := agentproto.Decode(data); err != nil || e != nil || kind != websocket.MessageText || f.Type != "ready" {
		t.Fatal("not ready", err)
	}
	t.Cleanup(func() { c.CloseNow() })
	return c
}

func TestFixSilentAgentLinkGoesOffline(t *testing.T) {
	f := setup(t)
	f.api.setHeartbeat(fixPingEvery, fixPongWithin)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	fixQuietLink(t, ctx, newFakeAgent(t, server, "beta", k))
	if !fixOnline(f, "beta") {
		t.Fatal("the agent never came online")
	}
	deadline := time.Now().Add(3 * time.Second)
	for fixOnline(f, "beta") {
		if time.Now().After(deadline) {
			t.Fatal("a silent agent stayed online")
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Requests now fail at once instead of waiting out the request timeout.
	start := time.Now()
	if _, err := f.api.config.Agents.List(ctx, "beta"); !errors.Is(err, agents.ErrOffline) || time.Since(start) > time.Second {
		t.Fatal("a dropped link still takes requests", err, time.Since(start))
	}
}

func TestFixAnsweringAgentLinkStaysOnline(t *testing.T) {
	f := setup(t)
	f.api.setHeartbeat(fixPingEvery, fixPongWithin)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	defer a.conn.CloseNow()
	time.Sleep(10 * fixPingEvery)
	if !fixOnline(f, "beta") {
		t.Fatal("an agent that answers pings was dropped")
	}
	if _, err := f.api.config.Agents.List(ctx, "beta"); err != nil {
		t.Fatal(err)
	}
}

// fixQuietStreams serves the control link like the fake agent, but leaves
// each attached stream unread, so a stream never answers a ping.
func fixQuietStreams(t *testing.T, ctx context.Context, a *fakeAgent) {
	t.Helper()
	c, err := a.handshake(ctx, "/agent/connect", a.hello)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	if _, _, err := c.Read(ctx); err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			_, data, err := c.Read(ctx)
			if err != nil {
				return
			}
			f, err := agentproto.Decode(data)
			if err != nil {
				return
			}
			res := agentproto.Frame{Type: "result", ID: f.ID}
			switch f.Type {
			case "list":
				res.Shells = []agentproto.Shell{{Name: "lab-term-1"}}
			case "attach":
				s, err := a.handshake(ctx, "/agent/stream", func(ch []byte) agentproto.Frame {
					return agentproto.Frame{Type: "stream", Machine: a.machine, Stream: f.Stream, Signature: encode(agentSign(a.t, a.key, agentproto.Stream, a.machine, ch, f.Stream))}
				})
				if err != nil {
					res.Error = "unavailable"
				} else {
					a.streams <- s
				}
			}
			if c.Write(ctx, websocket.MessageText, agentproto.Encode(res)) != nil {
				return
			}
		}
	}()
}

func TestFixSilentAgentStreamEnds(t *testing.T) {
	f := setup(t)
	f.api.setHeartbeat(fixPingEvery, fixPongWithin)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	fixQuietStreams(t, ctx, a)
	s, err := f.api.config.Agents.OpenStream(ctx, "beta", ft2cShell("lab-term-1", "$1"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	defer func() {
		for len(a.streams) > 0 {
			(<-a.streams).CloseNow()
		}
	}()
	// The bridge's output loop waits on the agent, as it always does.
	go func() { _, _ = s.Read(make([]byte, 64)) }()
	select {
	case <-s.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("a silent agent stream stayed open")
	}
	if !fixOnline(f, "beta") {
		t.Fatal("the stream's end took the answering link down")
	}
}

func TestFixAnsweringAgentStreamStaysOpen(t *testing.T) {
	f := setup(t)
	f.api.setHeartbeat(fixPingEvery, fixPongWithin)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	if err := a.connect(ctx, nil); err != nil {
		t.Fatal(err)
	}
	defer a.conn.CloseNow()
	s, err := f.api.config.Agents.OpenStream(ctx, "beta", ft2cShell("lab-term-1", "$1"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	got := make(chan []byte, 1)
	go func() {
		b := make([]byte, 64)
		n, _ := s.Read(b)
		got <- b[:n]
	}()
	time.Sleep(10 * fixPingEvery)
	select {
	case <-s.Done():
		t.Fatal("a stream that answers pings was ended")
	default:
	}
	if _, err := s.Write([]byte("hi")); err != nil {
		t.Fatal(err)
	}
	select {
	case b := <-got:
		if string(b) != "hi" {
			t.Fatalf("echo %q", b)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no echo")
	}
}
