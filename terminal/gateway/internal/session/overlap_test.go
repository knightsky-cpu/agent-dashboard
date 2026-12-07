package session

import (
	"bytes"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

// These tests prove observable serial outcomes with the real operations held
// open. The structure test additionally rejects zero-duration unlock windows:
// a scheduler is never required to choose the bad interleaving by chance.
func TestKillWinsInFlightIssuance(t *testing.T) {
	for _, method := range []string{"Create", "NewBootstrap", "Rotate"} {
		t.Run(method, func(t *testing.T) {
			table, clock := newTable(t)
			old, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			pause := newTablePause()
			defer pause.unblock()
			table.config.Now = func() time.Time { pause.wait(); return clock.Now() }
			var item Session
			var code string
			var callErr error
			done := make(chan struct{})
			pause.armed.Store(true)
			go func() {
				defer close(done)
				switch method {
				case "Create":
					item, callErr = table.Create("device-1")
				case "NewBootstrap":
					code, callErr = table.NewBootstrap()
				case "Rotate":
					item, callErr = table.Rotate(old.ID, PairingRotation)
				}
			}()
			waitForSignal(t, pause.entered)
			assertTableLocked(t, table)
			killed := make(chan struct{})
			go func() { defer close(killed); table.Kill() }()
			assertContenderBlocked(t, "Kill", killed)
			pause.unblock()
			waitForSignal(t, done)
			waitForSignal(t, killed)
			if callErr != nil {
				t.Fatalf("issuance before Kill failed: %v", callErr)
			}
			if table.Allowed(old.ID) || (item.ID != "" && table.Allowed(item.ID)) {
				t.Error("Kill left an in-flight session alive")
			}
			if code != "" && table.UseBootstrap(code) {
				t.Error("Kill left bootstrap usable")
			}
			if _, err := table.Create("device-1"); err == nil {
				t.Error("Create while killed")
			}
			if _, err := table.NewBootstrap(); err == nil {
				t.Error("bootstrap while killed")
			}
			table.ClearKill()
			if code != "" && table.UseBootstrap(code) {
				t.Error("ClearKill revived bootstrap")
			}
			if table.Allowed(old.ID) || (item.ID != "" && table.Allowed(item.ID)) {
				t.Error("ClearKill revived session")
			}
		})
	}
}

func TestOverlappingGrantUsesHaveOneWinner(t *testing.T) {
	for _, kind := range []string{"bootstrap", "ticket"} {
		t.Run(kind, func(t *testing.T) {
			table, clock := newTable(t)
			item, err := table.Create("device-1")
			if err != nil {
				t.Fatal(err)
			}
			var value, method string
			if kind == "bootstrap" {
				value, err = table.NewBootstrap()
				method = "UseBootstrap"
			} else {
				value, err = table.MintTicket(item.ID)
				method = "UseTicket"
			}
			if err != nil {
				t.Fatal(err)
			}
			pause := newTablePause()
			defer pause.unblock()
			table.config.Now = func() time.Time { pause.wait(); return clock.Now() }
			use := func() bool {
				if kind == "bootstrap" {
					return table.UseBootstrap(value)
				}
				return table.UseTicket(item.ID, value)
			}
			var first, second bool
			firstDone, secondDone := make(chan struct{}), make(chan struct{})
			pause.armed.Store(true)
			go func() { defer close(firstDone); first = use() }()
			waitForSignal(t, pause.entered)
			assertTableLocked(t, table)
			go func() { defer close(secondDone); second = use() }()
			assertContenderBlocked(t, method, secondDone)
			pause.unblock()
			waitForSignal(t, firstDone)
			waitForSignal(t, secondDone)
			if !first || second {
				t.Fatalf("single-use winners: first=%v second=%v", first, second)
			}
			if use() {
				t.Error("grant reusable after overlapping uses")
			}
		})
	}
}

func TestRevokeDeviceOverlapsRotation(t *testing.T) {
	for _, first := range []string{"Rotate", "RevokeDevice"} {
		t.Run(first, func(t *testing.T) {
			table, clock := newTable(t)
			var targets []Session
			for range 3 {
				item, err := table.Create("device-1")
				if err != nil {
					t.Fatal(err)
				}
				targets = append(targets, item)
			}
			other, err := table.Create("device-2")
			if err != nil {
				t.Fatal(err)
			}
			var mu sync.Mutex
			ended := make(map[string]int)
			table.OnEnd(func(id string) { mu.Lock(); defer mu.Unlock(); ended[id]++ })
			pause := newTablePause()
			defer pause.unblock()
			if first == "Rotate" {
				table.config.Now = func() time.Time { pause.wait(); return clock.Now() }
			} else {
				log, err := audit.New(pause, clock.Now, bytes.NewReader(bytes.Repeat([]byte{8}, 32)))
				if err != nil {
					t.Fatal(err)
				}
				table.config.Audit = log
			}
			var rotated Session
			var rotationErr error
			rotateDone, revokeDone := make(chan struct{}), make(chan struct{})
			rotate := func() { defer close(rotateDone); rotated, rotationErr = table.Rotate(targets[0].ID, PairingRotation) }
			revoke := func() { defer close(revokeDone); table.RevokeDevice("device-1") }
			pause.armed.Store(true)
			if first == "Rotate" {
				go rotate()
			} else {
				go revoke()
			}
			waitForSignal(t, pause.entered)
			assertTableLocked(t, table)
			if first == "Rotate" {
				go revoke()
				assertContenderBlocked(t, "RevokeDevice", revokeDone)
			} else {
				go rotate()
				assertContenderBlocked(t, "Rotate", rotateDone)
			}
			pause.unblock()
			waitForSignal(t, rotateDone)
			waitForSignal(t, revokeDone)
			if first == "Rotate" && rotationErr != nil {
				t.Fatalf("rotation first: %v", rotationErr)
			}
			if first == "RevokeDevice" && rotationErr == nil {
				t.Error("rotation revived revoked session")
			}
			for _, item := range targets {
				if table.Allowed(item.ID) {
					t.Error("device session survived revoke")
				}
			}
			if rotated.ID != "" && table.Allowed(rotated.ID) {
				t.Error("rotated session survived revoke")
			}
			if !table.Allowed(other.ID) {
				t.Error("other device was revoked")
			}
			mu.Lock()
			defer mu.Unlock()
			for _, item := range targets {
				if ended[item.ID] != 1 {
					t.Error("missing or duplicate device callback")
				}
			}
			want := 3
			if rotated.ID != "" {
				want++
				if ended[rotated.ID] != 1 {
					t.Error("missing or duplicate rotated callback")
				}
			}
			if len(ended) != want || ended[other.ID] != 0 {
				t.Error("unexpected device callback")
			}
		})
	}
}

func TestOnEndRegistrationOverlapsSessionEnd(t *testing.T) {
	table, clock := newTable(t)
	first, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	second, err := table.Create("device-2")
	if err != nil {
		t.Fatal(err)
	}
	pause := newTablePause()
	defer pause.unblock()
	log, err := audit.New(pause, clock.Now, bytes.NewReader(bytes.Repeat([]byte{8}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	table.config.Audit = log
	var mu sync.Mutex
	original, added := make(map[string]int), make(map[string]int)
	table.OnEnd(func(id string) { mu.Lock(); defer mu.Unlock(); original[id]++ })
	pause.armed.Store(true)
	ended, registered := make(chan struct{}), make(chan struct{})
	go func() { defer close(ended); table.Revoke(first.ID) }()
	waitForSignal(t, pause.entered)
	go func() {
		defer close(registered)
		table.OnEnd(func(id string) { mu.Lock(); defer mu.Unlock(); added[id]++ })
	}()
	assertContenderBlocked(t, "OnEnd", registered)
	pause.unblock()
	waitForSignal(t, ended)
	waitForSignal(t, registered)
	table.Revoke(second.ID)
	mu.Lock()
	defer mu.Unlock()
	// Registration is ordered after the first end's snapshot. It must persist
	// for subsequent ends, and the previously registered callback cannot vanish.
	if original[first.ID] != 1 || original[second.ID] != 1 || added[second.ID] != 1 || added[first.ID] != 0 {
		t.Error("overlapping registration lost or duplicated a callback")
	}
}

// A step-up (including one followed by pairing) cannot exempt a session from
// device revocation. Keep an unrelated stepped-up device alive as a control.
func TestRevokeDeviceEndsSteppedUpSessions(t *testing.T) {
	for _, pairing := range []bool{false, true} {
		name := "step-up"
		if pairing {
			name = "step-up-then-pairing"
		}
		t.Run(name, func(t *testing.T) {
			table, _ := newTable(t)
			var targets []Session
			for _, device := range []string{"device-1", "device-2"} {
				item, err := table.Create(device)
				if err != nil {
					t.Fatal(err)
				}
				item, err = table.Rotate(item.ID, StepUpRotation)
				if err != nil {
					t.Fatal(err)
				}
				if pairing {
					item, err = table.Rotate(item.ID, PairingRotation)
					if err != nil {
						t.Fatal(err)
					}
				}
				if item.StepUp.IsZero() {
					t.Fatal("fixture has no step-up")
				}
				targets = append(targets, item)
			}
			ended := make(map[string]int)
			table.OnEnd(func(id string) { ended[id]++ })
			table.RevokeDevice("device-1")
			if table.Allowed(targets[0].ID) || ended[targets[0].ID] != 1 {
				t.Error("stepped-up session survived device revocation")
			}
			if !table.Allowed(targets[1].ID) || ended[targets[1].ID] != 0 || len(ended) != 1 {
				t.Error("revocation reached another device")
			}
		})
	}
}

// Pause Kill after it marks the table killed but before it releases ownership.
// A killed check moved before Lock returns early instead of serialising here.
func TestIssuanceWaitsForInFlightKill(t *testing.T) {
	for _, method := range []string{"Create", "NewBootstrap"} {
		t.Run(method, func(t *testing.T) {
			table, clock := newTable(t)
			pause := newTablePause()
			defer pause.unblock()
			log, err := audit.New(pause, clock.Now, bytes.NewReader(bytes.Repeat([]byte{8}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			table.config.Audit = log
			killed, issued := make(chan struct{}), make(chan struct{})
			pause.armed.Store(true)
			go func() { defer close(killed); table.Kill() }()
			waitForSignal(t, pause.entered)
			assertTableLocked(t, table)
			var callErr error
			var item Session
			var code string
			go func() {
				defer close(issued)
				if method == "Create" {
					item, callErr = table.Create("device-1")
				} else {
					code, callErr = table.NewBootstrap()
				}
			}()
			assertContenderBlocked(t, method, issued)
			pause.unblock()
			waitForSignal(t, killed)
			waitForSignal(t, issued)
			if callErr == nil || item.ID != "" || code != "" {
				t.Error("issuance survived Kill")
			}
			table.ClearKill()
			if (item.ID != "" && table.Allowed(item.ID)) || (code != "" && table.UseBootstrap(code)) {
				t.Error("ClearKill revived in-flight issuance")
			}
		})
	}
}

type pausedRandomReader struct {
	reader *counterReader
	pause  *tablePause
}

func (r *pausedRandomReader) Read(data []byte) (int, error) {
	r.pause.wait()
	return r.reader.Read(data)
}

// Random is read after old-session validation and before invalidation. Hold
// that interval open so Kill must wait for the entire rotation transaction.
func TestRotationEntropySerialisesWithKill(t *testing.T) {
	table, _ := newTable(t)
	old, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	pause := newTablePause()
	defer pause.unblock()
	table.config.Random = &pausedRandomReader{reader: table.config.Random.(*counterReader), pause: pause}
	var next Session
	var callErr error
	rotated, killed := make(chan struct{}), make(chan struct{})
	pause.armed.Store(true)
	go func() { defer close(rotated); next, callErr = table.Rotate(old.ID, PairingRotation) }()
	waitForSignal(t, pause.entered)
	assertTableLocked(t, table)
	go func() { defer close(killed); table.Kill() }()
	assertContenderBlocked(t, "Kill", killed)
	pause.unblock()
	waitForSignal(t, rotated)
	waitForSignal(t, killed)
	if callErr != nil {
		t.Fatal(callErr)
	}
	if table.Allowed(old.ID) || table.Allowed(next.ID) {
		t.Error("Kill left rotation alive")
	}
}

// Stop runs before the map delete. With a lookup moved before Lock, the second
// call caches the live grant while the first call is held here, then reuses it.
func TestTicketUseSerialisesBeforeDelete(t *testing.T) {
	table, _ := newTable(t)
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	value, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	pause := newTablePause()
	defer pause.unblock()
	grant := table.state.tickets[value]
	grant.timer = &pausedStopTimer{Timer: grant.timer, pause: pause}
	var first, second bool
	one, two := make(chan struct{}), make(chan struct{})
	pause.armed.Store(true)
	go func() { defer close(one); first = table.UseTicket(item.ID, value) }()
	waitForSignal(t, pause.entered)
	assertTableLocked(t, table)
	go func() { defer close(two); second = table.UseTicket(item.ID, value) }()
	assertContenderBlocked(t, "UseTicket", two)
	pause.unblock()
	waitForSignal(t, one)
	waitForSignal(t, two)
	if !first || second {
		t.Fatalf("single-use winners before delete: first=%v second=%v", first, second)
	}
}
