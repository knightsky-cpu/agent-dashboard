package audit

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// TH1-5: the value after AuditSuppressed logs as device_endorsed, with only
// tags for the session and the device.
func TestTH1AEndorsedKindIsAppendedAndNamed(t *testing.T) {
	var out bytes.Buffer
	l, e := New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	if e = l.Record(AuditSuppressed+1, "session-secret", "device-secret", RootRoute, NoReason); e != nil {
		t.Fatal(e)
	}
	var event map[string]any
	if e = json.Unmarshal(out.Bytes(), &event); e != nil {
		t.Fatal(e)
	}
	if event["kind"] != "device_endorsed" {
		t.Fatalf("kind=%v, want device_endorsed", event["kind"])
	}
	if strings.Contains(out.String(), "secret") || len(event["session"].(string)) != 24 || len(event["device"].(string)) != 24 {
		t.Fatalf("tags: %s", out.String())
	}
}

// Existing numbers never shift: the new kind comes right after the last one.
func TestTH1AEndorsedFollowsAuditSuppressed(t *testing.T) {
	if DeviceEndorsed != AuditSuppressed+1 {
		t.Fatalf("DeviceEndorsed=%d, AuditSuppressed=%d", DeviceEndorsed, AuditSuppressed)
	}
}
