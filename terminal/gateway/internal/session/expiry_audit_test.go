package session

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"testing"
	"time"
)

// Removing Rotate's armLocked(next) leaves the rotated socket open indefinitely
// without traffic; calling Get/Allowed/Touch after rotating would mask that bug.
func TestRotatedSessionExpiresWithoutTraffic(t *testing.T) {
	for _, reason := range []Rotation{StepUpRotation, PairingRotation} {
		for _, deadline := range []string{"idle", "absolute"} {
			name := "step_up/"
			if reason == PairingRotation {
				name = "pairing/"
			}
			t.Run(name+deadline, func(t *testing.T) {
				table, clock := newTable(t)
				old, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				var ended []string
				table.OnEnd(func(id string) { ended = append(ended, id) })
				if deadline == "absolute" {
					for range 11 {
						clock.Advance(5 * time.Minute)
						if !table.Touch(old.ID) {
							t.Fatal("input refused before rotation")
						}
					}
				} else {
					clock.Advance(time.Minute)
				}
				next, err := table.Rotate(old.ID, reason)
				if err != nil {
					t.Fatal(err)
				}
				if len(ended) != 1 || ended[0] != old.ID {
					t.Fatal("old session not ended by rotation")
				}
				remaining := 10 * time.Minute
				if deadline == "absolute" {
					remaining = 5 * time.Minute
				}
				clock.Advance(remaining - time.Nanosecond)
				if len(ended) != 1 {
					t.Fatal("rotated session expired early")
				}
				clock.Advance(2 * time.Nanosecond)
				// Assert callbacks before any method can lazily expire next.
				if len(ended) != 2 || ended[1] != next.ID || len(table.state.sessions) != 0 {
					t.Fatalf("rotated expiry callbacks=%d sessions=%d", len(ended), len(table.state.sessions))
				}
				clock.Advance(time.Hour)
				if len(ended) != 2 {
					t.Fatal("duplicate rotated expiry notification")
				}
			})
		}
	}
}

// An expired code must release state and stop its pending timer on the first
// presentation, even if attempts remain and the callback has not run yet.
func TestExpiredBootstrapDroppedImmediatelyOnUse(t *testing.T) {
	for _, supplied := range []string{"correct", "wrong"} {
		t.Run(supplied, func(t *testing.T) {
			table, clock := newTable(t)
			value, err := table.NewBootstrap()
			if err != nil {
				t.Fatal(err)
			}
			timer := table.state.bootstrap.timer.(*fakeTimer)
			delayTimers(clock, time.Minute)
			if supplied == "wrong" {
				value = "incorrect"
			}
			if table.UseBootstrap(value) {
				t.Fatal("expired bootstrap accepted")
			}
			if table.state.bootstrap != nil || !timer.stopped {
				t.Fatal("expired bootstrap state or timer retained")
			}
		})
	}
}

type auditEvent struct{ Kind, Route, Reason string }

func readAuditEvents(t *testing.T, out *bytes.Buffer) []auditEvent {
	t.Helper()
	var events []auditEvent
	decoder := json.NewDecoder(out)
	for {
		var event auditEvent
		err := decoder.Decode(&event)
		if err == io.EOF {
			return events
		}
		if err != nil {
			t.Fatal(err)
		}
		events = append(events, event)
	}
}
func attachAudit(t *testing.T, table *Table, out *bytes.Buffer) {
	t.Helper()
	log, err := audit.New(out, table.config.Now, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	table.config.Audit = log
}

// Kill and ClearKill are separate events; one cannot cover for the other.
func TestKillSwitchAuditsEachTransition(t *testing.T) {
	table, _ := newTable(t)
	var out bytes.Buffer
	attachAudit(t, table, &out)
	for _, transition := range []struct {
		call   func()
		reason string
	}{
		{table.Kill, "killed"}, {table.ClearKill, "cleared"},
	} {
		transition.call()
		events := readAuditEvents(t, &out)
		want := auditEvent{"kill_switch", "/kill", transition.reason}
		if len(events) != 1 || events[0] != want {
			t.Fatalf("kill transition events=%v want=%v", events, want)
		}
	}
}

// Pin each event's route and the end reason, including expiry vs revocation.
func TestSessionAuditRoutesAndEndReasons(t *testing.T) {
	table, clock := newTable(t)
	var out bytes.Buffer
	attachAudit(t, table, &out)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	grant, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !table.UseTicket(item.ID, grant) {
		t.Fatal("live ticket refused")
	}
	next, err := table.Rotate(item.ID, PairingRotation)
	if err != nil {
		t.Fatal(err)
	}
	table.Revoke(next.ID)
	if _, err := table.Create("device-2"); err != nil {
		t.Fatal(err)
	}
	clock.Advance(10 * time.Minute)
	got := readAuditEvents(t, &out)
	want := []auditEvent{
		{"session_created", "/session", ""}, {"ticket_minted", "/ticket", ""}, {"ticket_used", "/ticket", ""},
		{"session_ended", "/session", "rotated"}, {"session_rotated", "/session", "rotated"},
		{"session_ended", "/session", "revoked"}, {"session_created", "/session", ""}, {"session_ended", "/session", "expired"},
	}
	if len(got) != len(want) {
		t.Fatalf("event count=%d want=%d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("event %d=%v want=%v", i, got[i], want[i])
		}
	}
}

// Omitting an identifier or tagging a rotation with the old ID breaks event
// correlation. Derive expected tags independently with the synthetic log key.
func TestSessionAuditTagsFollowEventIdentifiers(t *testing.T) {
	table, _ := newTable(t)
	defer table.Kill()
	var out bytes.Buffer
	attachAudit(t, table, &out)
	old, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	grant, err := table.MintTicket(old.ID)
	if err != nil || !table.UseTicket(old.ID, grant) {
		t.Fatal("ticket setup failed")
	}
	next, err := table.Rotate(old.ID, PairingRotation)
	if err != nil {
		t.Fatal(err)
	}
	table.Revoke(next.ID)
	expectedTag := func(domain, value string) string {
		mac := hmac.New(sha256.New, bytes.Repeat([]byte{5}, 32))
		mac.Write([]byte(domain + "\x00" + value))
		return hex.EncodeToString(mac.Sum(nil)[:12])
	}
	decoder := json.NewDecoder(&out)
	for i, want := range []struct{ kind, id string }{
		{"session_created", old.ID}, {"ticket_minted", old.ID}, {"ticket_used", old.ID},
		{"session_ended", old.ID}, {"session_rotated", next.ID}, {"session_ended", next.ID},
	} {
		var event struct{ Kind, Session, Device string }
		if err := decoder.Decode(&event); err != nil {
			t.Fatal(err)
		}
		if event.Kind != want.kind || event.Session != expectedTag("session", want.id) || event.Device != expectedTag("device", "device-1") {
			t.Fatalf("event %d has incorrect kind or identifier tags", i)
		}
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		t.Fatal("unexpected extra audit event")
	}
}
