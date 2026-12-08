package device

import (
	"agentdashboard/terminal/gateway/internal/audit"
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestPairingAuditVocabularyAndPrivacy(t *testing.T) {
	kinds := []string{"pairing_code_minted", "pairing_code_redeemed", "pairing_redemption_failed", "pairing_lockout", "device_paired"}
	reasons := []string{"pairing_failure_1", "pairing_failure_2", "pairing_failure_3", "pairing_failure_4", "pairing_failure_5", "pairing_locked", "pairing_limit"}
	for i, name := range kinds {
		var out bytes.Buffer
		l, e := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
		if e != nil {
			t.Fatal(e)
		}
		if e = l.Record(audit.PasskeyAdded+audit.Kind(i+1), "typed-secret", "code-secret", audit.RootRoute, audit.NoReason); e != nil {
			t.Fatal(e)
		}
		var event map[string]any
		if e = json.Unmarshal(out.Bytes(), &event); e != nil {
			t.Fatal(e)
		}
		if event["kind"] != name || strings.Contains(out.String(), "secret") || len(event["device"].(string)) != 24 || len(event["session"].(string)) != 24 {
			t.Errorf("kind %s: %v", name, event)
		}
	}
	for i, name := range reasons {
		var out bytes.Buffer
		l, e := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
		if e != nil {
			t.Fatal(e)
		}
		if e = l.Record(audit.PasskeyAdded+3, "typed-secret", "code-secret", audit.RootRoute, audit.WebauthnCborUtf8+audit.Reason(i+1)); e != nil {
			t.Fatal(e)
		}
		var event map[string]any
		if e = json.Unmarshal(out.Bytes(), &event); e != nil {
			t.Fatal(e)
		}
		if event["reason"] != name || strings.Contains(out.String(), "secret") {
			t.Errorf("reason %s: %v", name, event)
		}
	}
}
func TestPairingAuditEvents(t *testing.T) {
	f := setup(t)
	issuer, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	var out bytes.Buffer
	l, e := audit.New(&out, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{7}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = l
	code := mint(t, f, s.ID)
	g := redeem(t, f, code)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	_, next, e := finishPair(t, f, g, "", ch, 2, false)
	if e != nil {
		t.Fatal(e)
	}
	typed := "typed-secret"
	for range 5 {
		_, _ = redeemer(t, f.r).RedeemPairingCode(typed)
	}
	_, _ = redeemer(t, f.r).RedeemPairingCode(code)
	decoder := json.NewDecoder(bytes.NewReader(out.Bytes()))
	var events []map[string]any
	for decoder.More() {
		var ev map[string]any
		if e = decoder.Decode(&ev); e != nil {
			t.Fatal(e)
		}
		events = append(events, ev)
	}
	if len(events) != 10 {
		t.Fatalf("event count=%d", len(events))
	}
	expected := []struct{ kind, sid, did, reason string }{
		{"pairing_code_minted", s.ID, issuer.ID, ""}, {"pairing_code_redeemed", "", issuer.ID, ""}, {"device_paired", next.ID, issuer.ID, ""},
	}
	for i := 1; i <= 5; i++ {
		expected = append(expected, struct{ kind, sid, did, reason string }{"pairing_redemption_failed", "", "", fmt.Sprintf("pairing_failure_%d", i)})
	}
	expected = append(expected, struct{ kind, sid, did, reason string }{"pairing_lockout", "", "", "pairing_locked"}, struct{ kind, sid, did, reason string }{"pairing_redemption_failed", "", "", "pairing_locked"})
	// Obtain the exact HMAC tags from the same log without duplicating its algorithm.
	var tags bytes.Buffer
	tagLog, _ := audit.New(&tags, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{7}, 32)))
	for i, want := range expected {
		tags.Reset()
		_ = tagLog.Record(audit.SessionCreated, want.sid, want.did, audit.RootRoute, audit.NoReason)
		var ev map[string]any
		_ = json.Unmarshal(tags.Bytes(), &ev)
		for _, field := range []string{"session", "device"} {
			if !reflect.DeepEqual(events[i][field], ev[field]) {
				t.Fatalf("event %d %s tag", i, field)
			}
		}
		if events[i]["kind"] != want.kind {
			t.Fatalf("event %d kind=%v", i, events[i]["kind"])
		}
		reason, _ := events[i]["reason"].(string)
		if reason != want.reason {
			t.Fatalf("event %d reason=%s", i, reason)
		}
	}
	for _, secret := range []string{code, g, typed, issuer.ID, s.ID, next.ID, string(ch)} {
		if strings.Contains(out.String(), secret) {
			t.Fatal("pairing audit leaked input")
		}
	}
}
func TestPairingAuditOutsideLock(t *testing.T) {
	for _, mode := range []string{"mint", "redeem", "fail", "lockout", "passkey", "key"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			var call func()
			switch mode {
			case "mint":
				call = func() { _, _ = minter(t, f.r).MintPairingCode(s.ID) }
			case "redeem":
				code := mint(t, f, s.ID)
				call = func() { _, _ = redeemer(t, f.r).RedeemPairingCode(code) }
			case "fail", "lockout":
				if mode == "lockout" {
					for range 4 {
						_, _ = redeemer(t, f.r).RedeemPairingCode("bad")
					}
				}
				call = func() { _, _ = redeemer(t, f.r).RedeemPairingCode("bad") }
			default:
				g := pairingGrant(t, f, s.ID)
				ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(mode == "key"))
				call = func() { _, _, _ = finishPair(t, f, g, "", ch, 2, mode == "key") }
			}
			w := &blockingRegistryWriter{entered: make(chan struct{}), release: make(chan struct{})}
			l, e := audit.New(w, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
			if e != nil {
				t.Fatal(e)
			}
			f.r.config.Audit = l
			t.Cleanup(func() {
				select {
				case <-w.release:
				default:
					close(w.release)
				}
			})
			done := make(chan struct{})
			go func() { defer close(done); call() }()
			wait(t, w.entered)
			probe := make(chan struct{})
			go func() { defer close(probe); f.r.StepUpFresh("missing", time.Minute) }()
			select {
			case <-probe:
			case <-time.After(2 * time.Second):
				close(w.release)
				wait(t, done)
				t.Fatal("pairing audit holds registry lock")
			}
			close(w.release)
			wait(t, done)
		})
	}
}
