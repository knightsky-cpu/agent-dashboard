package device

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
)

// TH1-5: Endorse records device_endorsed like Revoke: the session tag is the
// acting session, the device tag the target, no reason when saved,
// not_saved when it took effect but could not be saved, nothing when refused.

type th1aLine struct {
	Kind, Reason, Session, Device string
}

type th1aEndorse struct {
	f      *fixture
	log    *bytes.Buffer
	disk   *flakySave
	as     session.Session
	acting Device
	target Device
}

func th1aEndorseSetup(t *testing.T) *th1aEndorse {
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
	a, as := pbKeyDevice(t, f, 1, 8)
	b, _ := enroll(t, f, 2)
	return &th1aEndorse{f: f, log: buf, disk: disk, as: as, acting: a, target: b}
}

func (c *th1aEndorse) lines(t *testing.T) (out []th1aLine) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(c.log.Bytes()))
	for dec.More() {
		var l th1aLine
		if e := dec.Decode(&l); e != nil {
			t.Fatal(e)
		}
		out = append(out, l)
	}
	return
}

func (c *th1aEndorse) endorsed(t *testing.T) (out []th1aLine) {
	t.Helper()
	for _, l := range c.lines(t) {
		if l.Kind == "device_endorsed" {
			out = append(out, l)
		}
	}
	return
}

// tag finds the tag the log gave an id earlier: the session of the key add
// is the acting session, the device of the target's enrolment is the target.
func (c *th1aEndorse) tag(t *testing.T, kind string, device bool) string {
	t.Helper()
	found := ""
	for _, l := range c.lines(t) { // the last: the target enrolled after the acting device
		if l.Kind == kind {
			found = l.Session
			if device {
				found = l.Device
			}
		}
	}
	if found == "" {
		t.Fatal("no", kind)
	}
	return found
}

func TestTH1AEndorseWritesOneDeviceEndorsedLine(t *testing.T) {
	c := th1aEndorseSetup(t)
	actingSession, targetDevice := c.tag(t, "device_key_added", false), c.tag(t, "device_enrolled", true)
	proof := endorseKey(t, key(8), passkeyOwner(2))
	if e := c.f.r.Endorse(c.as.ID, c.target.ID, proof); e != nil {
		t.Fatal(e)
	}
	got := c.endorsed(t)
	if len(got) != 1 || got[0].Reason != "" || got[0].Session != actingSession || got[0].Device != targetDevice {
		t.Fatalf("lines %+v (want session %s device %s)", got, actingSession, targetDevice)
	}
	// Never keys, proofs, signatures, labels or raw ids.
	b64 := base64.RawURLEncoding.EncodeToString
	for _, secret := range []string{proof.Signature, proof.PublicKey, b64(pbPub(key(2))), "lane-1", c.as.ID, c.target.ID} {
		if secret != "" && strings.Contains(c.log.String(), secret) {
			t.Fatalf("the log holds %q", secret)
		}
	}
}

func TestTH1AEndorseNotSavedIsLoggedAsSuch(t *testing.T) {
	c := th1aEndorseSetup(t)
	c.disk.fail = true
	if e := c.f.r.Endorse(c.as.ID, c.target.ID, endorseKey(t, key(8), passkeyOwner(2))); !errors.Is(e, ErrNotSaved) {
		t.Fatal(e)
	}
	got := c.endorsed(t)
	if len(got) != 1 || got[0].Reason != "not_saved" {
		t.Fatalf("lines %+v", got)
	}
}

func TestTH1ARefusedEndorseLogsNothing(t *testing.T) {
	for name, try := range map[string]func(t *testing.T, c *th1aEndorse) error{
		"passkey proof": func(t *testing.T, c *th1aEndorse) error {
			return c.f.r.Endorse(c.as.ID, c.target.ID, endorsePasskey(t, 1, passkeyOwner(2), 2))
		},
		"bad signature": func(t *testing.T, c *th1aEndorse) error {
			return c.f.r.Endorse(c.as.ID, c.target.ID, endorseKey(t, key(8), passkeyOwner(3)))
		},
		"owners limit": func(t *testing.T, c *th1aEndorse) error {
			th1aFill(t, c.f, th1aLimit)
			return c.f.r.Endorse(c.as.ID, c.target.ID, endorseKey(t, key(8), passkeyOwner(2)))
		},
	} {
		t.Run(name, func(t *testing.T) {
			c := th1aEndorseSetup(t)
			c.disk.fail = true // a refusal must not read as "not saved" either
			e := try(t, c)
			if e == nil || errors.Is(e, ErrNotSaved) {
				t.Fatalf("want a refusal, got %v", e)
			}
			if got := c.endorsed(t); len(got) != 0 {
				t.Fatalf("a refused endorse logged %+v", got)
			}
		})
	}
}
