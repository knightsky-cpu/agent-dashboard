package device

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

// HZ FT-178 F7 (M24): device_enrolled is written once, for an enrolment that
// completed. A FinishEnrollment whose grant expired is refused, writes no
// device_enrolled line, and leaves no device.
func TestHZExpiredFinishEnrollmentWritesNoEnrolledEvent(t *testing.T) {
	f := setup(t)
	var out bytes.Buffer
	log, e := audit.New(&out, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{5}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = log
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(1, ch)
	f.clock.Advance(10 * time.Minute)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e == nil {
		t.Fatal("expired grant completed")
	}
	if n := strings.Count(out.String(), `"kind":"device_enrolled"`); n != 0 {
		t.Fatalf("an expired enrolment was audited as enrolled %d times: %s", n, out.String())
	}
	if len(f.r.Devices()) != 0 {
		t.Fatal("an expired enrolment left a device")
	}
	// A fresh grant that completes is audited exactly once.
	g = f.grant(t)
	ch = challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao = registration(1, ch)
	if _, _, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao); e != nil {
		t.Fatal(e)
	}
	if n := strings.Count(out.String(), `"kind":"device_enrolled"`); n != 1 {
		t.Fatalf("a completed enrolment was audited %d times", n)
	}
}
