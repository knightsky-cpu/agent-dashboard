package agents

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// Pass H5t: the hardening follow-ups for the hub's agent registry.

func h5tOnline(r *Registry, machine string) bool {
	for _, m := range r.Machines() {
		if m.Name == machine {
			return m.Online
		}
	}
	return false
}

func h5tListed(r *Registry, machine string) bool {
	for _, m := range r.Machines() {
		if m.Name == machine {
			return true
		}
	}
	return false
}

// Review 145 F6: a removal stands only once agents.json is saved. On a save
// error the agent stays, connected, and Remove reports the failure.
func TestH5RemoveKeptWhenSaveFails(t *testing.T) {
	r, _, s := newRegistry(t, Config{RequestTimeout: time.Second, StreamTimeout: time.Second})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	l, err := connectAs(t, r, "alpha", k, f)
	if err != nil {
		t.Fatal(err)
	}
	saved := append([]byte(nil), s.last...)
	s.mu.Lock()
	s.fail = true
	s.mu.Unlock()
	if err := r.Remove("alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal("an unsaved removal must report unavailable", err)
	}
	if !h5tListed(r, "alpha") || !h5tOnline(r, "alpha") {
		t.Fatal("the agent was removed although agents.json was not saved")
	}
	select {
	case <-f.hungup:
		t.Fatal("an unsaved removal hung up the agent")
	case <-l.Done():
		t.Fatal("an unsaved removal closed the link")
	default:
	}
	ch, _ := Challenge()
	if !r.Verify(agentproto.Connect, "alpha", ch, "", signFor(t, k, agentproto.Connect, "alpha", ch, "")) {
		t.Fatal("the kept agent no longer verifies")
	}
	if string(s.last) != string(saved) {
		t.Fatal("the saved state changed")
	}
	// Saving works again: the removal goes through and is saved.
	s.mu.Lock()
	s.fail = false
	s.mu.Unlock()
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	if h5tListed(r, "alpha") || string(s.last) != `{"version":1,"agents":[]}` {
		t.Fatal("removal not applied and saved", string(s.last))
	}
	select {
	case <-f.hungup:
	case <-time.After(time.Second):
		t.Fatal("the removed agent's link was kept")
	}
}

// Review 150 M5: Remove takes the link out of the map in the same locked step
// that forgets the agent, so no request reaches a removed agent's link in the
// moment before the link closes.
func TestH5RemoveDropsLinkUnderLock(t *testing.T) {
	r, _, f := connected(t, 200*time.Millisecond)
	var inMap bool
	var listErr error
	r.removeHook = func() {
		r.mu.Lock()
		_, inMap = r.links["alpha"]
		r.mu.Unlock()
		_, listErr = r.List(context.Background(), "alpha")
	}
	if err := r.Remove("alpha"); err != nil {
		t.Fatal(err)
	}
	if inMap {
		t.Fatal("the removed agent's link was still in the map after Remove unlocked")
	}
	if !errors.Is(listErr, ErrOffline) {
		t.Fatal("a request during removal", listErr)
	}
	select {
	case fr := <-f.sentCh:
		t.Fatal("a request reached the removed agent", fr)
	default:
	}
}

// Review 148 M1 and M7: once the registry is shut down no enrollment begins or
// finishes, even with a code or challenge given out just before, and the
// refusal is "unavailable" (503), not "forbidden".
func TestH5EnrollAfterShutdownUnavailable(t *testing.T) {
	r, _, _ := newRegistry(t, Config{})
	k := newKey(t)
	pub := agentproto.MarshalPublic(&k.PublicKey)
	code, err := r.NewCode()
	if err != nil {
		t.Fatal(err)
	}
	// The moment between Shutdown marking the registry closed and its
	// CloseAll clearing the code: the code is still there.
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	if _, err := r.BeginEnroll(code, "alpha", pub); !errors.Is(err, ErrOffline) {
		t.Fatal("BeginEnroll after Shutdown", err)
	}
	r.mu.Lock()
	r.closed = false
	r.mu.Unlock()
	code, _ = r.NewCode()
	ch, err := r.BeginEnroll(code, "alpha", pub)
	if err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, "alpha", ch, "")); !errors.Is(err, ErrOffline) {
		t.Fatal("FinishEnroll after Shutdown", err)
	}
	if h5tListed(r, "alpha") {
		t.Fatal("enrolled after Shutdown")
	}
	r.Shutdown()
	if _, err := r.BeginEnroll(code, "alpha", pub); !errors.Is(err, ErrOffline) {
		t.Fatal("BeginEnroll after a full Shutdown", err)
	}
	if err := r.FinishEnroll(ch, signFor(t, k, agentproto.Enroll, "alpha", ch, "")); !errors.Is(err, ErrOffline) {
		t.Fatal("FinishEnroll after a full Shutdown", err)
	}
}

// Review 150 M1: a finish refused while killed still uses the challenge up,
// so it cannot enroll once the kill switch is cleared without a CloseAll.
func TestH5KilledFinishUsesChallengeUp(t *testing.T) {
	var mu sync.Mutex
	killed := false
	set := func(v bool) { mu.Lock(); killed = v; mu.Unlock() }
	r, _, _ := newRegistry(t, Config{Killed: func() bool { mu.Lock(); defer mu.Unlock(); return killed }})
	k := newKey(t)
	code, _ := r.NewCode()
	ch, err := r.BeginEnroll(code, "alpha", agentproto.MarshalPublic(&k.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	sig := signFor(t, k, agentproto.Enroll, "alpha", ch, "")
	set(true)
	if err := r.FinishEnroll(ch, sig); err == nil {
		t.Fatal("finished while killed")
	}
	set(false)
	if err := r.FinishEnroll(ch, sig); !errors.Is(err, ErrForbidden) {
		t.Fatal("a challenge refused while killed enrolled later", err)
	}
	if h5tListed(r, "alpha") {
		t.Fatal("enrolled")
	}
}

// Review 148 M6: an offer withdrawn while the attach request is still out
// (Remove or CloseAll) ends OpenStream with ErrOffline and nothing else.
func TestH5OfferWithdrawnDuringAttach(t *testing.T) {
	for _, how := range []string{"remove", "closeall"} {
		t.Run(how, func(t *testing.T) {
			r, _, f := connected(t, 5*time.Second)
			type res struct {
				s   *Stream
				err error
			}
			done := make(chan res, 1)
			go func() {
				s, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
				done <- res{s, err}
			}()
			req := f.next(t) // the attach is out; the agent never answers it
			if req.Type != "attach" {
				t.Fatal(req)
			}
			if how == "remove" {
				if err := r.Remove("alpha"); err != nil {
					t.Fatal(err)
				}
			} else {
				r.CloseAll()
			}
			select {
			case got := <-done:
				if got.s != nil || !errors.Is(got.err, ErrOffline) {
					t.Fatal(got)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("OpenStream kept waiting after the offer was withdrawn")
			}
		})
	}
}

// h5tSender is an agent link whose send the test drives.
type h5tSender struct {
	f       *fakeLink
	sending chan context.Context
	release chan error
}

func (s *h5tSender) send(ctx context.Context, b []byte) error {
	s.sending <- ctx
	if err := <-s.release; err != nil {
		return err
	}
	// Like the WebSocket write: a write whose context is done fails.
	if err := ctx.Err(); err != nil {
		return err
	}
	return s.f.send(ctx, b)
}

func h5tConnectWith(t *testing.T, timeout time.Duration, send func(context.Context, []byte) error) (*Registry, *Link, *fakeLink) {
	t.Helper()
	r, _, _ := newRegistry(t, Config{RequestTimeout: timeout, StreamTimeout: timeout})
	k := newKey(t)
	enroll(t, r, "alpha", k)
	f := newFakeLink()
	ch, _ := Challenge()
	if send == nil {
		send = f.send
	}
	l, err := r.Connect("alpha", ch, signFor(t, k, agentproto.Connect, "alpha", ch, ""), send, f.hangup)
	if err != nil {
		t.Fatal(err)
	}
	return r, l, f
}

// Review 151 M1: the frame is written on the hub's own time limit, never the
// caller's context: a caller cancelled mid-write must not cut the write.
func TestH5SendOutlivesCallerCancel(t *testing.T) {
	s := &h5tSender{sending: make(chan context.Context, 1), release: make(chan error, 1)}
	r, l, f := h5tConnectWith(t, 2*time.Second, s.send)
	s.f = f
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := r.List(ctx, "alpha"); done <- err }()
	sctx := <-s.sending
	cancel()
	time.Sleep(20 * time.Millisecond)
	if sctx.Err() != nil {
		t.Fatal("the caller's cancel reached the write's context")
	}
	s.release <- nil
	req := f.next(t)
	if err := <-done; !errors.Is(err, ErrOffline) {
		t.Fatal("a cancelled caller got", err)
	}
	if !h5tOnline(r, "alpha") {
		t.Fatal("a cancelled caller took the agent offline")
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID}) // late: dropped, link kept
	select {
	case <-f.hungup:
		t.Fatal("hung up")
	default:
	}
}

// Review 151 M2: a caller that has already given up leaves no waiter behind:
// many of them never fill the in-flight cap.
func TestH5CancelledCallersLeaveNoWaiters(t *testing.T) {
	r, l, f := h5tConnectWith(t, 2*time.Second, nil)
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	for range 2 * MaxInFlight {
		if _, err := r.List(gone, "alpha"); !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
	}
	done := make(chan error, 1)
	go func() { _, err := r.List(context.Background(), "alpha"); done <- err }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{}})
	if err := <-done; err != nil {
		t.Fatal("cancelled callers filled the in-flight cap", err)
	}
}

// Review 151 M3: a real write failure closes the link: the machine goes
// offline and the transport is hung up.
func TestH5SendFailureClosesLink(t *testing.T) {
	r, l, f := h5tConnectWith(t, 2*time.Second, func(context.Context, []byte) error { return errors.New("broken pipe") })
	if _, err := r.List(context.Background(), "alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal(err)
	}
	select {
	case <-f.hungup:
	case <-time.After(time.Second):
		t.Fatal("a failed write left the transport up")
	}
	select {
	case <-l.Done():
	default:
		t.Fatal("link not done")
	}
	if h5tOnline(r, "alpha") {
		t.Fatal("still online after a failed write")
	}
}

// Review 151 M4: a write that never completes is cut at the request timeout.
func TestH5StalledSendIsBounded(t *testing.T) {
	r, _, _ := h5tConnectWith(t, 200*time.Millisecond, func(ctx context.Context, _ []byte) error {
		<-ctx.Done()
		return ctx.Err()
	})
	done := make(chan error, 1)
	start := time.Now()
	go func() { _, err := r.List(context.Background(), "alpha"); done <- err }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
		if d := time.Since(start); d < 150*time.Millisecond {
			t.Fatal("gave up before the timeout", d)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a stalled write held the request past its timeout")
	}
}

// Review 151 M5: a caller that gives up while waiting for the reply is
// answered at once, not at the request timeout.
func TestH5CallerCancelEndsReplyWait(t *testing.T) {
	r, _, f := h5tConnectWith(t, 5*time.Second, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := r.List(ctx, "alpha"); done <- err }()
	f.next(t)
	start := time.Now()
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
		if d := time.Since(start); d > time.Second {
			t.Fatal("cancel noticed late", d)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the reply wait ignored the caller's cancel")
	}
	if !h5tOnline(r, "alpha") {
		t.Fatal("offline after a caller gave up")
	}
}

// Review 151 N1: a slow write and the wait for its reply share one request
// timeout; together they never take twice as long.
func TestH5SendAndReplyShareTimeout(t *testing.T) {
	const timeout = 500 * time.Millisecond
	r, _, _ := h5tConnectWith(t, timeout, func(ctx context.Context, _ []byte) error {
		select {
		case <-time.After(300 * time.Millisecond):
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	start := time.Now()
	if _, err := r.List(context.Background(), "alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal(err)
	}
	if d := time.Since(start); d > timeout+150*time.Millisecond || d < timeout-50*time.Millisecond {
		t.Fatalf("a slow write and no reply took %v, want about %v", d, timeout)
	}
}

// Review 133 R133-1, the agent stream: once Touch reports the session over,
// neither input nor a resize is written to the agent, and the stream ends.
// Each runs first on its own stream, so neither hides behind the other.
func TestH5StreamRefusesInputWhenTouchFails(t *testing.T) {
	for _, first := range []string{"write", "resize"} {
		t.Run(first, func(t *testing.T) {
			r, l, f := connected(t, 2*time.Second)
			opened := make(chan *Stream, 1)
			go func() {
				s, _ := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
				opened <- s
			}()
			req := f.next(t)
			conn := newFakeStream()
			if _, err := r.ClaimStream("alpha", req.Stream, conn); err != nil {
				t.Fatal(err)
			}
			l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
			s := <-opened
			var mu sync.Mutex
			live := true
			s.Touch = func() bool { mu.Lock(); defer mu.Unlock(); return live }
			if n, err := s.Write([]byte("live")); n != 4 || err != nil {
				t.Fatal("live input", n, err)
			}
			<-conn.fromHub
			mu.Lock()
			live = false
			mu.Unlock()
			if first == "write" {
				if n, err := s.Write([]byte("late")); n != 0 || !errors.Is(err, ErrSessionEnded) {
					t.Fatal("input after the session ended", n, err)
				}
			} else if err := s.Resize(30, 90); !errors.Is(err, ErrSessionEnded) {
				t.Fatal("resize after the session ended", err)
			}
			select {
			case fr := <-conn.fromHub:
				t.Fatalf("written to the agent after the session ended: %q", fr.data)
			default:
			}
			select {
			case <-s.Done():
			default:
				t.Fatal("the stream outlived its session")
			}
			select {
			case <-conn.closed:
			default:
				t.Fatal("the agent's transport was left open")
			}
		})
	}
}

// Review 165 F1: a removal whose save fails closes nothing and withdraws
// nothing: an attached stream stays open and a pending offer stays claimable.
func TestH5UnsavedRemoveLeavesStreamsAndOffers(t *testing.T) {
	r, l, f := connected(t, 2*time.Second)
	opened := make(chan *Stream, 2)
	go func() {
		s, _ := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-1", "$1"))
		opened <- s
	}()
	req := f.next(t)
	conn := newFakeStream()
	if _, err := r.ClaimStream("alpha", req.Stream, conn); err != nil {
		t.Fatal(err)
	}
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID})
	active := <-opened
	type res struct {
		s   *Stream
		err error
	}
	waiting := make(chan res, 1)
	go func() {
		s, err := r.OpenStream(context.Background(), "alpha", ft2cShell("lab-term-2", "$1"))
		waiting <- res{s, err}
	}()
	offer := f.next(t) // the offer is pending; nothing has claimed it
	l.Deliver(agentproto.Frame{Type: "result", ID: offer.ID})
	saver := &saver{fail: true}
	r.mu.Lock()
	r.config.Save = saver.save
	r.mu.Unlock()
	if err := r.Remove("alpha"); !errors.Is(err, ErrOffline) {
		t.Fatal("unsaved removal", err)
	}
	time.Sleep(50 * time.Millisecond)
	select {
	case <-active.Done():
		t.Fatal("an unsaved removal closed an attached stream")
	case <-conn.closed:
		t.Fatal("an unsaved removal closed a stream's transport")
	case got := <-waiting:
		t.Fatal("an unsaved removal withdrew a pending offer", got)
	default:
	}
	claimed, err := r.ClaimStream("alpha", offer.Stream, newFakeStream())
	if err != nil {
		t.Fatal("the pending offer was withdrawn", err)
	}
	if got := <-waiting; got.err != nil || got.s != claimed {
		t.Fatal("the waiting socket did not get its stream", got)
	}
	active.Close()
	claimed.Close()
}

// Review 165 F5: reply waits that time out or are cancelled each give their
// in-flight place back: more than MaxInFlight of them never fill the cap.
func TestH5AbandonedReplyWaitsFreeTheirPlaces(t *testing.T) {
	r, l, f := connected(t, 150*time.Millisecond)
	for range MaxInFlight + 2 { // the agent never answers: each times out
		if _, err := r.List(context.Background(), "alpha"); !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
		f.next(t)
	}
	for range MaxInFlight + 2 { // each caller gives up after its frame is out
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { _, err := r.List(ctx, "alpha"); done <- err }()
		f.next(t)
		cancel()
		if err := <-done; !errors.Is(err, ErrOffline) {
			t.Fatal(err)
		}
	}
	done := make(chan error, 1)
	go func() { _, err := r.List(context.Background(), "alpha"); done <- err }()
	req := f.next(t)
	l.Deliver(agentproto.Frame{Type: "result", ID: req.ID, Shells: []agentproto.Shell{}})
	if err := <-done; err != nil {
		t.Fatal("abandoned waits filled the in-flight cap", err)
	}
}
