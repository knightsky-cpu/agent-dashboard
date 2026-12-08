package device

import (
	"bytes"
	"crypto/elliptic"
	"encoding/json"
	"errors"
	"reflect"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

type auditCase struct {
	f         *fixture
	call      func() error
	kind      audit.Kind
	reason    audit.Reason
	sid, did  string
	resultIDs func() (string, string)
}

var auditedOperations = []string{"enroll", "step ok", "step refused", "step utf8", "step early refusal", "key step ok", "key step refused", "key step early refusal", "add passkey", "add key", "revoke self", "revoke other", "reset"}

func prepareAuditCase(t testing.TB, name string) auditCase {
	t.Helper()
	f := setup(t)
	if name == "enroll" {
		g := f.grant(t)
		ch := challenge(t, f.r, Binding{GrantID: g}, Register)
		cd, ao := registration(1, ch)
		c := auditCase{f: f, kind: audit.DeviceEnrolled}
		var sid, did string
		c.call = func() error {
			d, s, err := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
			sid, did = s.ID, d.ID
			return err
		}
		c.resultIDs = func() (string, string) { return sid, did }
		return c
	}
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	c := auditCase{f: f, sid: s.ID, did: d.ID}
	switch name {
	case "step ok", "step refused", "step utf8", "step early refusal":
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
		id, cd, ad, sig := assertion(1, ch, 2)
		c.kind = audit.StepUpOk
		if name == "step refused" {
			sig = nil
			c.kind = audit.StepUpRefused
			c.reason = audit.WebauthnSignature
		}
		if name == "step utf8" {
			cd = []byte{0xff, 0xfe}
			c.kind = audit.StepUpRefused
			c.reason = audit.WebauthnClientUtf8
		}
		if name == "step early refusal" {
			ch = nil
			c.kind = audit.StepUpRefused
			c.reason = audit.DeviceChallenge
			c.did = ""
		}
		c.call = func() error { _, err := f.r.StepUp(s.ID, ch, id, cd, ad, sig); return err }
	case "key step ok", "key step refused", "key step early refusal":
		addKey(t, f, s.ID, 8)
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		k := key(8)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		sig := sign(k, keyMessage("assert", ch))
		c.kind = audit.StepUpOk
		if name == "key step refused" {
			sig = nil
			c.kind = audit.StepUpRefused
			c.reason = audit.DeviceSignature
		}
		if name == "key step early refusal" {
			ch = nil
			c.kind = audit.StepUpRefused
			c.reason = audit.DeviceChallenge
			c.did = ""
		}
		c.call = func() error { _, err := f.r.DeviceKeyStepUp(s.ID, ch, pub, sig); return err }
	case "add passkey":
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
		cd, ao := registration(2, ch)
		c.kind = audit.PasskeyAdded
		c.call = func() error { return f.r.AddPasskey(s.ID, ch, cd, ao) }
	case "add key":
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		k := key(8)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		c.kind = audit.DeviceKeyAdded
		c.call = func() error { return f.r.AddDeviceKey(s.ID, ch, pub, sign(k, keyMessage("register", ch))) }
	case "revoke self":
		c.kind = audit.DeviceRevokedSelf
		c.call = func() error { return f.r.Revoke(s.ID, d.ID) }
	case "revoke other":
		other, _ := enroll(t, f, 2)
		c.kind = audit.DeviceRevokedOther
		c.did = other.ID
		c.call = func() error { return f.r.Revoke(s.ID, other.ID) }
	case "reset":
		c.kind = audit.RegistryReset
		c.sid = ""
		c.did = ""
		c.call = f.r.Reset
	default:
		t.Fatal("unknown audit operation")
	}
	return c
}

func TestEveryAuditedOperationHasExactTagsAndReason(t *testing.T) {
	for _, name := range auditedOperations {
		t.Run(name, func(t *testing.T) {
			c := prepareAuditCase(t, name)
			var out bytes.Buffer
			log, err := audit.New(&out, c.f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{4}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			c.f.r.config.Audit = log
			err = c.call()
			if (err != nil) != (c.kind == audit.StepUpRefused) {
				t.Fatalf("operation error: %v", err)
			}
			var got map[string]any
			decoder := json.NewDecoder(bytes.NewReader(out.Bytes()))
			if err := decoder.Decode(&got); err != nil {
				t.Fatal("audit event missing", err)
			}
			if decoder.More() {
				t.Fatal("extra registry event")
			}
			if name == "enroll" {
				c.sid, c.did = c.resultIDs()
			}
			out.Reset()
			if err := log.Record(c.kind, c.sid, c.did, audit.RootRoute, c.reason); err != nil {
				t.Fatal(err)
			}
			var want map[string]any
			if err := json.Unmarshal(out.Bytes(), &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("event = %v, want %v", got, want)
			}
			for _, field := range []string{"session", "device"} {
				if name == "reset" || (name == "step early refusal" || name == "key step early refusal") && field == "device" {
					if _, exists := got[field]; exists {
						t.Error("event invented identity")
					}
					continue
				}
				tag, ok := got[field].(string)
				if !ok || len(tag) != 24 {
					t.Errorf("%s tag absent or invalid", field)
				}
			}
		})
	}
}

type blockingRegistryWriter struct {
	entered, release chan struct{}
	once             sync.Once
}

func (w *blockingRegistryWriter) Write(b []byte) (int, error) {
	w.once.Do(func() { close(w.entered) })
	<-w.release
	return len(b), nil
}

func TestEveryRegistryAuditWriteIsOutsideLock(t *testing.T) {
	for _, name := range auditedOperations {
		t.Run(name, func(t *testing.T) {
			c := prepareAuditCase(t, name)
			w := &blockingRegistryWriter{entered: make(chan struct{}), release: make(chan struct{})}
			var release sync.Once
			unblock := func() { release.Do(func() { close(w.release) }) }
			t.Cleanup(unblock)
			log, err := audit.New(w, c.f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			c.f.r.config.Audit = log
			done := make(chan error, 1)
			go func() { done <- c.call() }()
			wait(t, w.entered)
			probe := make(chan struct{})
			go func() { defer close(probe); _ = c.f.r.StepUpFresh("missing", time.Minute) }()
			select {
			case <-probe:
			case <-time.After(2 * time.Second):
				// Release before reporting so both goroutines can finish on mutants.
				unblock()
				wait(t, probe)
				<-done
				t.Fatal("blocking registry audit held registry lock")
			}
			select {
			case <-done:
				t.Error("operation returned before its audit write finished")
			default:
			}
			unblock()
			select {
			case err := <-done:
				if (err != nil) != (c.kind == audit.StepUpRefused) {
					t.Error("unexpected operation result", err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal(errors.New("operation did not finish after audit release"))
			}
		})
	}
}
