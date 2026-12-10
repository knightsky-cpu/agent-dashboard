package device

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
)

// Pass DS1: a restrictive change (Revoke, Kill, Reset) or ClearKill whose save
// failed keeps its in-memory effect and says so with ErrNotSaved; the registry
// remembers it is unsaved and retries, on any borrow, at most once per 10 s.

type flakySave struct {
	fail  bool
	calls int
	last  []byte
}

func (s *flakySave) save(b []byte) error {
	s.calls++
	if s.fail {
		return errors.New("disk full")
	}
	s.last = bytes.Clone(b)
	return nil
}

// ds1Case is a registry with two enrolled devices: a (stepped up, session sa)
// and b (session sb), saving through a flakySave, with its audit lines in log.
type ds1Case struct {
	f      *fixture
	disk   *flakySave
	log    *bytes.Buffer
	sa, sb session.Session
	a, b   Device
}

func ds1Setup(t *testing.T) *ds1Case {
	t.Helper()
	buf := &bytes.Buffer{}
	log, e := audit.New(buf, nil, &seededReader{n: 77})
	if e != nil {
		t.Fatal(e)
	}
	f := setupAudited(t, log)
	f.r.config.Audit = log
	disk := &flakySave{}
	f.r.config.Save = disk.save
	a, sa := enroll(t, f, 1)
	sa = step(t, f, sa, 1, 1)
	b, sb := enroll(t, f, 2)
	buf.Reset()
	disk.calls, disk.last = 0, nil
	return &ds1Case{f: f, disk: disk, log: buf, sa: sa, sb: sb, a: a, b: b}
}

type auditLine struct{ Kind, Reason string }

func (c *ds1Case) lines(t *testing.T) (out []auditLine) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(c.log.Bytes()))
	for dec.More() {
		var l auditLine
		if e := dec.Decode(&l); e != nil {
			t.Fatal(e)
		}
		out = append(out, l)
	}
	return
}

// The restrictive operations, and ClearKill (after a saved Kill).
var ds1Operations = map[string]func(c *ds1Case) error{
	"revoke": func(c *ds1Case) error { return c.f.r.Revoke(c.sa.ID, c.b.ID) },
	"kill":   func(c *ds1Case) error { return c.f.r.Kill() },
	"reset":  func(c *ds1Case) error { return c.f.r.Reset() },
	"clear-kill": func(c *ds1Case) error {
		fail := c.disk.fail
		c.disk.fail = false
		if e := c.f.r.Kill(); e != nil {
			return fmt.Errorf("kill before clear-kill: %w", e)
		}
		c.log.Reset()
		c.disk.fail = fail
		return c.f.r.ClearKill()
	},
}

// What the operation left in memory: the durable state and which sessions live.
func (c *ds1Case) effect() string {
	_, okA := c.f.sessions.Get(c.sa.ID)
	_, okB := c.f.sessions.Get(c.sb.ID)
	return fmt.Sprintf("%s a=%t b=%t", currentState(c.f), okA, okB)
}

func TestNotSavedIsReportedAndTheEffectKept(t *testing.T) {
	for name, op := range ds1Operations {
		saved := ds1Setup(t)
		if e := op(saved); e != nil {
			t.Fatalf("%s with a working disk: %v", name, e)
		}
		if saved.f.r.Unsaved() {
			t.Fatalf("%s with a working disk left the registry unsaved", name)
		}
		failed := ds1Setup(t)
		failed.disk.fail = true
		e := op(failed)
		if !errors.Is(e, ErrNotSaved) {
			t.Fatalf("%s with a failing disk returned %v, want ErrNotSaved", name, e)
		}
		if !failed.f.r.Unsaved() {
			t.Fatalf("%s with a failing disk did not mark the registry unsaved", name)
		}
		if saved.effect() != failed.effect() {
			t.Fatalf("%s: the in-memory effect differs when the save failed:\n%s\n%s", name, saved.effect(), failed.effect())
		}
	}
}

func TestNotSavedIsItsOwnSentinel(t *testing.T) {
	if ErrNotSaved == nil || ErrNotSaved.Error() != "device: not saved" {
		t.Fatalf("ErrNotSaved = %v", ErrNotSaved)
	}
	for _, other := range []error{ErrNotPaired, errors.New("device: not saved")} {
		if errors.Is(other, ErrNotSaved) {
			t.Fatalf("%v matches ErrNotSaved", other)
		}
	}
}

// Nothing changed and nothing pending: no save is tried, and no error.
func TestNothingChangedIsNotAnError(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.ClearKill(); e != nil {
		t.Fatalf("clearing a kill switch that is off returned %v", e)
	}
	if c.disk.calls != 0 || c.f.r.Unsaved() {
		t.Fatal("an unchanged state was saved or marked unsaved")
	}
}

// A later successful save clears the flag and stops the error.
func TestASuccessfulSaveClearsUnsaved(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.Revoke(c.sa.ID, c.b.ID); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	if e := c.f.r.Kill(); !errors.Is(e, ErrNotSaved) {
		t.Fatalf("a kill while the disk still fails returned %v", e)
	}
	c.disk.fail = false
	if e := c.f.r.Kill(); e != nil {
		t.Fatalf("a kill once the disk recovered returned %v", e)
	}
	if c.f.r.Unsaved() || !bytes.Equal(c.disk.last, currentState(c.f)) {
		t.Fatal("the recovered save did not write the state or clear unsaved")
	}
	if e := c.f.r.ClearKill(); e != nil {
		t.Fatalf("clear-kill after recovery returned %v", e)
	}
	// The saved file has the revoke: a restart keeps b revoked.
	r, _ := restored(t, c.f, c.disk.last)
	if info, ok := r.DeviceInfo(c.b.ID); !ok || !info.Revoked {
		t.Fatal("the revoke was not saved")
	}
}

// Reverting to what is on disk needs no save: unsaved clears.
func TestRevertingToTheSavedStateClearsUnsaved(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.Kill(); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	if e := c.f.r.ClearKill(); e != nil {
		t.Fatalf("clearing back to the saved state returned %v", e)
	}
	if c.f.r.Unsaved() {
		t.Fatal("unsaved after the state matched the disk again")
	}
}

// Any borrow retries an unsaved state, at most once per 10 s on the registry's clock.
func TestReadsRetryAtMostOncePerTenSeconds(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.Revoke(c.sa.ID, c.b.ID); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	calls := c.disk.calls
	reads := func() {
		c.f.r.Devices()
		c.f.r.Counts()
		c.f.r.DeviceInfo(c.a.ID)
		c.f.r.Unsaved()
	}
	reads()
	c.f.clock.Advance(10*time.Second - time.Nanosecond)
	reads()
	if c.disk.calls != calls {
		t.Fatalf("retried within 10 s: %d saves, want %d", c.disk.calls, calls)
	}
	c.f.clock.Advance(time.Nanosecond)
	reads()
	reads()
	if c.disk.calls != calls+1 {
		t.Fatalf("at 10 s: %d saves, want %d", c.disk.calls, calls+1)
	}
	// The disk recovers: the next due read writes the state, without another change.
	c.disk.fail = false
	c.f.clock.Advance(10*time.Second - time.Nanosecond)
	reads()
	if c.disk.last != nil || !c.f.r.Unsaved() {
		t.Fatal("saved before the 10 s were up")
	}
	c.f.clock.Advance(time.Nanosecond)
	c.f.r.Counts()
	if !bytes.Equal(c.disk.last, currentState(c.f)) {
		t.Fatal("a due read did not save the unsaved revoke")
	}
	if c.f.r.Unsaved() {
		t.Fatal("still unsaved after the read-time save")
	}
	// Once saved, reads never save again.
	calls = c.disk.calls
	c.f.clock.Advance(time.Hour)
	reads()
	if c.disk.calls != calls {
		t.Fatal("a saved registry saved again on a read")
	}
}

// The audit line is still written (the change took effect), with not_saved.
func TestNotSavedAuditReasons(t *testing.T) {
	want := map[string][]auditLine{
		"revoke":     {{"device_revoked_other", ""}},
		"reset":      {{"registry_reset", ""}},
		"kill":       {{"kill_switch", "killed"}},
		"clear-kill": {{"kill_switch", "cleared"}},
	}
	notSaved := map[string][]auditLine{
		"revoke":     {{"device_revoked_other", "not_saved"}},
		"reset":      {{"registry_reset", "not_saved"}},
		"kill":       {{"kill_switch", "killed"}, {"kill_switch", "not_saved"}},
		"clear-kill": {{"kill_switch", "cleared"}, {"kill_switch", "not_saved"}},
	}
	for name, op := range ds1Operations {
		for _, fail := range []bool{false, true} {
			c := ds1Setup(t)
			c.disk.fail = fail
			_ = op(c)
			var got []auditLine
			for _, l := range c.lines(t) {
				if l.Kind != "session_ended" {
					got = append(got, l)
				}
			}
			exp := want[name]
			if fail {
				exp = notSaved[name]
			}
			if fmt.Sprint(got) != fmt.Sprint(exp) {
				t.Fatalf("%s (save fails: %t): audit %v, want %v", name, fail, got, exp)
			}
		}
	}
}

// A self-revoke is reported the same way, with its own event kind.
func TestSelfRevokeNotSaved(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.Revoke(c.sb.ID, c.b.ID); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	got := c.lines(t)
	found := false
	for _, l := range got {
		if l.Kind == "device_revoked_self" {
			found = l.Reason == "not_saved"
		}
	}
	if !found {
		t.Fatalf("self-revoke audit %v", got)
	}
}

// A refused operation keeps its own error even while an older change is unsaved.
func TestARefusalKeepsItsOwnError(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	if e := c.f.r.Revoke(c.sa.ID, c.b.ID); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	c.log.Reset()
	e := c.f.r.Revoke(c.sa.ID, c.b.ID)
	if e == nil || errors.Is(e, ErrNotSaved) || e.Error() != "device: revoked" {
		t.Fatalf("revoking a revoked device returned %v", e)
	}
	if len(c.lines(t)) != 0 {
		t.Fatal("a refused revoke was audited")
	}
}

// Permissive changes keep today's behaviour: kept in memory, no error.
func TestPermissiveChangesStaySilent(t *testing.T) {
	c := ds1Setup(t)
	c.disk.fail = true
	ch := challenge(t, c.f.r, Binding{SessionID: c.sa.ID}, Register)
	cd, ao := registration(3, ch)
	if e := c.f.r.AddPasskey(c.sa.ID, ch, cd, ao); e != nil {
		t.Fatalf("an unsaved passkey addition returned %v", e)
	}
	if info, _ := c.f.r.DeviceInfo(c.a.ID); info.Passkeys != 2 {
		t.Fatal("the passkey was not kept in memory")
	}
	if !c.f.r.Unsaved() {
		t.Fatal("an unsaved passkey addition did not mark the registry unsaved")
	}
}
