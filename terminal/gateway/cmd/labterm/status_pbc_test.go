package main

import (
	"testing"

	"agentdashboard/terminal/gateway/internal/device"
)

// PBc-go item 3: labterm admin status reports the stored endorsements the
// load of devices.json dropped.
func TestPBCStatusLine(t *testing.T) {
	n := device.RegistryCounts{Devices: 3, Revoked: 1, Passkeys: 2, DeviceKeys: 2, DroppedEndorsements: 2}
	if got := statusLine(n, false); got != "devices=3 revoked=1 passkeys=2 dropped_endorsements=2 killed=false" {
		t.Fatal(got)
	}
	n.Killed, n.DroppedEndorsements = true, 0
	if got := statusLine(n, true); got != "devices=3 revoked=1 passkeys=2 dropped_endorsements=0 killed=true unsaved=1" {
		t.Fatal(got)
	}
}
