package device

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

// HZ pass for DS1's open test gaps (F2 to F5).

// fullLine is one audit line with every field but its time.
type fullLine struct {
	Kind, Session, Device, Agent, Route, Reason string
}

func decodeFull(t *testing.T, raw []byte) (out []fullLine) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	for dec.More() {
		var l fullLine
		if e := dec.Decode(&l); e != nil {
			t.Fatal(e)
		}
		out = append(out, l)
	}
	return
}

// expectedLine is the line a second log with the same key writes for the
// call; tags are keyed, so this is the only way to know them.
func expectedLine(t *testing.T, seed uint64, kind audit.Kind, sid, did string, route audit.Route, reason audit.Reason) fullLine {
	t.Helper()
	var buf bytes.Buffer
	log, e := audit.New(&buf, nil, &seededReader{n: seed})
	if e != nil {
		t.Fatal(e)
	}
	if e := log.Record(kind, sid, did, route, reason); e != nil {
		t.Fatal(e)
	}
	got := decodeFull(t, buf.Bytes())
	if len(got) != 1 {
		t.Fatal("expected one line", got)
	}
	return got[0]
}

// DS1-F3: the not_saved lines carry every field the change's own event
// does: the kill switch's on the kill route with no tags; a revoke's with the
// acting session's and the target device's tags on the root route; a reset's
// with none.
func TestHZNotSavedAuditLinesAreComplete(t *testing.T) {
	const seed = 77 // ds1Setup's audit key
	for name, tc := range map[string]struct {
		op   string
		want func(c *ds1Case) fullLine
	}{
		"kill": {"kill", func(*ds1Case) fullLine {
			return expectedLine(t, seed, audit.KillSwitch, "", "", audit.KillRoute, audit.NotSaved)
		}},
		"clear-kill": {"clear-kill", func(*ds1Case) fullLine {
			return expectedLine(t, seed, audit.KillSwitch, "", "", audit.KillRoute, audit.NotSaved)
		}},
		"revoke": {"revoke", func(c *ds1Case) fullLine {
			return expectedLine(t, seed, audit.DeviceRevokedOther, c.sa.ID, c.b.ID, audit.RootRoute, audit.NotSaved)
		}},
		"reset": {"reset", func(*ds1Case) fullLine {
			return expectedLine(t, seed, audit.RegistryReset, "", "", audit.RootRoute, audit.NotSaved)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			c := ds1Setup(t)
			c.disk.fail = true
			if e := ds1Operations[tc.op](c); !errors.Is(e, ErrNotSaved) {
				t.Fatal(e)
			}
			var got []fullLine
			for _, l := range decodeFull(t, c.log.Bytes()) {
				if l.Reason == "not_saved" {
					got = append(got, l)
				}
			}
			want := tc.want(c)
			if len(got) != 1 || got[0] != want {
				t.Fatalf("not_saved lines %+v, want exactly %+v", got, want)
			}
		})
	}
}

// blockingWriter is an audit writer whose write of a not_saved line blocks
// until released, as a stuck disk or pipe would.
type blockingWriter struct {
	entered chan struct{}
	release chan struct{}
	armed   atomic.Bool
}

func (w *blockingWriter) Write(p []byte) (int, error) {
	if w.armed.Load() && strings.Contains(string(p), `"reason":"not_saved"`) {
		w.entered <- struct{}{}
		<-w.release
	}
	return len(p), nil
}

// DS1-F2: the kill switch's not_saved audit line is written after the
// registry's lock is let go. While that write is stuck, the registry still
// answers every other borrow.
func TestHZStuckAuditWriteDoesNotHoldTheRegistryLock(t *testing.T) {
	for name, op := range map[string]func(*Registry) error{
		"kill":       func(r *Registry) error { return r.Kill() },
		"clear-kill": func(r *Registry) error { return r.ClearKill() },
	} {
		t.Run(name, func(t *testing.T) {
			w := &blockingWriter{entered: make(chan struct{}, 1), release: make(chan struct{})}
			log, e := audit.New(w, nil, &seededReader{n: 77})
			if e != nil {
				t.Fatal(e)
			}
			f := setupAudited(t, log)
			f.r.config.Audit = log
			disk := &flakySave{}
			f.r.config.Save = disk.save
			if name == "clear-kill" {
				if e := f.r.Kill(); e != nil {
					t.Fatal(e)
				}
			}
			disk.fail = true
			w.armed.Store(true)
			done := make(chan error, 1)
			go func() { done <- op(f.r) }()
			t.Cleanup(func() {
				select {
				case <-w.release:
				default:
					close(w.release)
				}
			})
			select {
			case <-w.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("the not_saved line was never written")
			}
			borrowed := make(chan struct{})
			go func() { f.r.Counts(); f.r.Unsaved(); close(borrowed) }()
			select {
			case <-borrowed:
			case <-time.After(3 * time.Second):
				t.Fatal("the registry lock is held across the audit write")
			}
			close(w.release)
			select {
			case e := <-done:
				if !errors.Is(e, ErrNotSaved) {
					t.Fatalf("returned %v", e)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the change never returned")
			}
		})
	}
}

// DS1-F4: the retry interval is read off the registry's clock against the
// time of the last attempt. When the clock steps back, a due retry is not
// brought forward: nothing is retried until the clock is a whole interval
// past the last attempt again, and then it is retried once.
func TestHZRetryWithTheClockStepBack(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.Kill(); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	tried := c.f.clock.Now()
	calls := c.disk.calls
	reads := func() { c.f.r.Counts(); c.f.r.Unsaved(); c.f.r.Devices() }
	setClock := func(at time.Time) {
		c.f.clock.mu.Lock()
		c.f.clock.now = at
		c.f.clock.mu.Unlock()
	}
	for _, back := range []time.Duration{time.Nanosecond, 3 * time.Second, time.Hour} {
		setClock(tried.Add(-back))
		reads()
		if c.disk.calls != calls {
			t.Fatalf("a clock %v behind the last attempt retried the save", back)
		}
	}
	setClock(tried.Add(retryEvery - time.Nanosecond))
	reads()
	if c.disk.calls != calls {
		t.Fatal("retried before a whole interval had passed")
	}
	setClock(tried.Add(retryEvery))
	reads()
	reads()
	if c.disk.calls != calls+1 {
		t.Fatalf("at the interval: %d saves, want %d", c.disk.calls, calls+1)
	}
}

// DS1-F5: with no audit log configured, a kill switch change that was not
// saved is still reported and does not panic.
func TestHZNotSavedWithoutAnAuditLog(t *testing.T) {
	f := setup(t)
	if f.r.config.Audit != nil {
		t.Fatal("the fixture has an audit log")
	}
	disk := &flakySave{fail: true}
	f.r.config.Save = disk.save
	if e := f.r.Kill(); !errors.Is(e, ErrNotSaved) {
		t.Fatalf("kill returned %v", e)
	}
	disk.fail = false
	if e := f.r.Kill(); e != nil {
		t.Fatal(e)
	}
	disk.fail = true
	if e := f.r.ClearKill(); !errors.Is(e, ErrNotSaved) {
		t.Fatalf("clear-kill returned %v", e)
	}
}
