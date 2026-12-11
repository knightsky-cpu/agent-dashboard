package device

import (
	"bytes"
	"crypto/elliptic"
	"fmt"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

// TH1-4 layer B: the registry refuses any change that would make the encoded
// owners frame longer than MaxFrame-4096, with "device: owners limit", and a
// refused change leaves the devices, usedIds, sessions and saved bytes alone.

const th1aLimit = agentproto.MaxFrame - 4096

func th1aSize(f *fixture) int {
	o := f.r.Owners()
	return len(agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &o}))
}

// th1aChars is the base64 length of an n-byte credential id.
func th1aChars(n int) int { return (n*4 + 2) / 3 }

// th1aFill adds invented live devices (internal, nothing saved) until the
// owners frame is exactly target bytes: whole 1023-byte-id devices first,
// then one device whose two ids are tuned byte by byte.
func th1aFill(t *testing.T, f *fixture, target int) {
	t.Helper()
	pub := key(250).PublicKey
	n := 0
	add := func(ids ...int) *Device {
		n++
		d := &Device{ID: fmt.Sprintf("filler-%d", n), Label: "filler", Created: f.clock.Now()}
		for _, l := range ids {
			d.Passkeys = append(d.Passkeys, webauthn.Credential{ID: bytes.Repeat([]byte{0xEE}, l), PublicKey: &pub})
		}
		f.r.with(func(s *registryState) { s.devices[d.ID] = d })
		return d
	}
	if th1aSize(f) > target {
		t.Fatalf("fixture already %d over %d", th1aSize(f), target)
	}
	for target-th1aSize(f) > 2900 {
		add(1023)
	}
	d := add(16, 16)
	gap := target - th1aSize(f)
	for a := 16; a <= 1023; a++ {
		for b := 16; b <= 1023; b++ {
			if th1aChars(a)-th1aChars(16)+th1aChars(b)-th1aChars(16) == gap {
				d.Passkeys[0].ID, d.Passkeys[1].ID = bytes.Repeat([]byte{0xEE}, a), bytes.Repeat([]byte{0xED}, b)
				if th1aSize(f) != target {
					t.Fatalf("tuned to %d, want %d", th1aSize(f), target)
				}
				return
			}
		}
	}
	t.Fatalf("no tuning for a gap of %d", gap)
}

// th1aTake is what a refused change must leave alone.
func th1aTake(f *fixture, saves *int) string {
	var used int
	f.r.with(func(s *registryState) {
		used = len(s.usedIDs)
	})
	var state []byte
	f.r.with(func(s *registryState) { state = encodeState(s.devices, s.usedIDs, s.killed) })
	o := f.r.Owners()
	return fmt.Sprintf("%x|%d|%d|sessions=%d|saves=%d", state, used, len(agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &o})), f.sessionRandom.n, *saves)
}

// th1aCase prepares a change and returns the call that makes it.
type th1aCase struct {
	name string
	prep func(t *testing.T, f *fixture) func() error
	// grows: the call makes a device (a new session and a used id).
	makes bool
}

func th1aCases() []th1aCase {
	return []th1aCase{
		{name: "endorse", prep: func(t *testing.T, f *fixture) func() error {
			_, as := pbKeyDevice(t, f, 1, 8)
			b, _ := enroll(t, f, 2)
			return func() error { return f.r.Endorse(as.ID, b.ID, endorseKey(t, key(8), passkeyOwner(2))) }
		}},
		{name: "add passkey", prep: func(t *testing.T, f *fixture) func() error {
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, Register)
			cd, ao := registration(2, ch)
			return func() error { return f.r.AddPasskey(s.ID, ch, cd, ao) }
		}},
		{name: "add device key", prep: func(t *testing.T, f *fixture) func() error {
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
			k := key(8)
			pub := elliptic.Marshal(k.Curve, k.X, k.Y)
			return func() error { return f.r.AddDeviceKey(s.ID, ch, pub, sign(k, keyMessage("register", ch))) }
		}},
		{name: "pairing finish key", makes: true, prep: func(t *testing.T, f *fixture) func() error {
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			g := pairingGrant(t, f, s.ID)
			ch := challenge(t, f.r, Binding{GrantID: g}, DeviceKey)
			return func() error { _, _, e := finishPair(t, f, g, "lane-2", ch, 8, true); return e }
		}},
		{name: "pairing finish passkey", makes: true, prep: func(t *testing.T, f *fixture) func() error {
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			g := pairingGrant(t, f, s.ID)
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			return func() error { _, _, e := finishPair(t, f, g, "lane-2", ch, 2, false); return e }
		}},
		{name: "enrol finish", makes: true, prep: func(t *testing.T, f *fixture) func() error {
			g := f.grant(t)
			ch := challenge(t, f.r, Binding{GrantID: g}, Register)
			cd, ao := registration(2, ch)
			return func() error { _, _, e := f.r.FinishEnrollment(g, "lane-2", ch, cd, ao); return e }
		}},
	}
}

func TestTH1AOwnersLimitRefusesGrowthAndAcceptsTheBoundary(t *testing.T) {
	for _, c := range th1aCases() {
		t.Run(c.name, func(t *testing.T) {
			// How much the change adds, from an unfilled twin.
			twin := setup(t)
			call := c.prep(t, twin)
			// One filler first, so the list the change joins is not empty
			// (its first element would carry no comma).
			th1aFill(t, twin, th1aSize(twin)+600)
			before := th1aSize(twin)
			if e := call(); e != nil {
				t.Fatal("twin:", e)
			}
			delta := th1aSize(twin) - before

			// One byte over the limit: refused, and nothing moved.
			over := setup(t)
			saves := 0
			over.r.config.Save = func([]byte) error { saves++; return nil }
			call = c.prep(t, over)
			th1aFill(t, over, th1aLimit-delta+1)
			over.r.with(func(s *registryState) { s.saved = encodeState(s.devices, s.usedIDs, s.killed) })
			saves = 0
			was := th1aTake(over, &saves)
			if e := call(); e == nil || e.Error() != "device: owners limit" {
				t.Fatalf("one byte over the limit: %v", e)
			}
			if now := th1aTake(over, &saves); now != was {
				t.Fatal("a refused change moved state:\n", was, "\n", now)
			}
			if n := th1aSize(over); n != th1aLimit-delta+1 || n > agentproto.MaxFrame {
				t.Fatalf("frame is %d", n)
			}

			// Exactly at the limit: accepted.
			at := setup(t)
			call = c.prep(t, at)
			th1aFill(t, at, th1aLimit-delta)
			if e := call(); e != nil {
				t.Fatal("exactly at the limit:", e)
			}
			if n := th1aSize(at); n != th1aLimit {
				t.Fatalf("frame is %d, want %d", n, th1aLimit)
			}
		})
	}
}
