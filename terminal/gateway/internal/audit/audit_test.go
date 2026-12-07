package audit

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// Removing the closed vocabulary or emitting a raw identifier leaks the fixture secrets.
func TestMetadataOnly(t *testing.T) {
	var out bytes.Buffer
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	log, err := New(&out, func() time.Time { return now }, bytes.NewReader(bytes.Repeat([]byte{7}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	if err := log.Record(SessionCreated, "cookie-secret", "key-secret", SessionRoute, NoReason); err != nil {
		t.Fatalf("record: %v", err)
	}
	if err := log.Record(GateRejected, "ticket-secret", "code-secret", Route(255), Reason(255)); err != nil {
		t.Fatal(err)
	}
	if err := log.Record(Kind(255), "body-secret", "query-secret", RootRoute, NoReason); err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"cookie-secret", "key-secret", "ticket-secret", "code-secret", "body-secret", "query-secret"} {
		if strings.Contains(out.String(), secret) {
			t.Fatalf("secret was logged: %s", secret)
		}
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("lines = %d", len(lines))
	}
	var event map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &event); err != nil {
		t.Fatal(err)
	}
	if event["kind"] != "session_created" || event["route"] != "/session" || event["time"] != "2026-01-01T00:00:00Z" {
		t.Fatalf("metadata = %v", event)
	}
	if len(event["session"].(string)) != 24 || len(event["device"].(string)) != 24 {
		t.Fatalf("tags = %v", event)
	}
	if strings.Contains(lines[1], "255") || strings.Contains(lines[2], "255") {
		t.Fatal("unrecognised values escaped the vocabulary")
	}
}

func TestTagsAreStableWithinLogAndUnlinkableAcrossLogs(t *testing.T) {
	var a, b bytes.Buffer
	one, _ := New(&a, time.Now, bytes.NewReader(bytes.Repeat([]byte{1}, 32)))
	two, _ := New(&b, time.Now, bytes.NewReader(bytes.Repeat([]byte{2}, 32)))
	one.Record(SessionEnded, "same", "same", RootRoute, Expired)
	one.Record(SessionEnded, "same", "same", RootRoute, Expired)
	one.Record(SessionEnded, "different", "different", RootRoute, Expired)
	two.Record(SessionEnded, "same", "same", RootRoute, Expired)
	var first, second, third, different map[string]any
	decoder := json.NewDecoder(&a)
	decoder.Decode(&first)
	decoder.Decode(&second)
	if err := decoder.Decode(&different); err != nil {
		t.Fatal(err)
	}
	json.NewDecoder(&b).Decode(&third)
	if first["session"] != second["session"] || first["session"] == third["session"] || first["session"] == first["device"] {
		t.Fatal("tags lack stability, key separation, or domain separation")
	}
	if first["session"] == different["session"] || first["device"] == different["device"] {
		t.Fatal("different identifiers collapsed to the same tag")
	}
}

func TestConcurrentRecordsAreWholeEvents(t *testing.T) {
	var out bytes.Buffer
	log, _ := New(&out, time.Now, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
	var group sync.WaitGroup
	for range 40 {
		group.Go(func() {
			if err := log.Record(TicketUsed, "session", "device", TicketRoute, NoReason); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	decoder := json.NewDecoder(&out)
	for range 40 {
		var value map[string]any
		if err := decoder.Decode(&value); err != nil {
			t.Fatal(err)
		}
	}
}

type failedWriter struct{}

func (failedWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }
func TestAuditEntropyAndWriterFailures(t *testing.T) {
	if _, err := New(nil, nil, nil); err == nil {
		t.Fatal("nil writer accepted")
	}
	if _, err := New(io.Discard, nil, bytes.NewReader(nil)); err == nil {
		t.Fatal("failed entropy ignored")
	}
	log, err := New(failedWriter{}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := log.Record(SessionEnded, "", "", RootRoute, NoReason); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("write error=%v", err)
	}
}

// A fixed default key would link identifiers across gateway log instances.
func TestDefaultEntropySeparatesLogs(t *testing.T) {
	var tags []string
	for range 2 {
		var out bytes.Buffer
		log, err := New(&out, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := log.Record(SessionCreated, "same", "device-1", SessionRoute, NoReason); err != nil {
			t.Fatal(err)
		}
		var event struct{ Session string }
		if err := json.Unmarshal(out.Bytes(), &event); err != nil {
			t.Fatal(err)
		}
		if event.Session == "" {
			t.Fatal("session tag missing")
		}
		tags = append(tags, event.Session)
	}
	if tags[0] == tags[1] {
		t.Fatal("default entropy linked independent logs")
	}
}
