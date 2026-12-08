package device

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/base64"
	"testing"
)

func TestTokenRetriesOneCollisionThenSucceeds(t *testing.T) {
	for _, kind := range []string{"grant", "device"} {
		t.Run(kind, func(t *testing.T) {
			f := setup(t)
			var old string
			var call func() (string, error)
			if kind == "grant" {
				old = f.grant(t)
				code, err := f.sessions.NewBootstrap()
				if err != nil {
					t.Fatal(err)
				}
				call = func() (string, error) { return f.r.BeginEnrollment(code) }
			} else {
				d, _ := enroll(t, f, 1)
				old = d.ID
				if err := f.r.Reset(); err != nil {
					t.Fatal(err)
				}
				g := f.grant(t)
				ch := challenge(t, f.r, Binding{GrantID: g}, Register)
				cd, ao := registration(2, ch)
				call = func() (string, error) { d, _, err := f.r.FinishEnrollment(g, "lane-2", ch, cd, ao); return d.ID, err }
			}
			raw, err := base64.RawURLEncoding.DecodeString(old)
			if err != nil {
				t.Fatal(err)
			}
			fresh := bytes.Repeat([]byte{99}, len(raw))
			f.r.config.Random = bytes.NewReader(append(bytes.Clone(raw), fresh...))
			got, err := call()
			if err != nil || got != base64.RawURLEncoding.EncodeToString(fresh) {
				t.Fatalf("collision did not retry to fresh token: %q, %v", got, err)
			}
		})
	}
}

func TestCloneDeviceCopiesEveryDeviceKey(t *testing.T) {
	a, b := key(8), key(9)
	source := &Device{DeviceKeys: []*ecdsa.PublicKey{&a.PublicKey, &b.PublicKey}}
	copy := cloneDevice(source)
	if len(copy.DeviceKeys) != 2 {
		t.Fatal("key snapshots missing")
	}
	for i, k := range copy.DeviceKeys {
		if k == nil || !k.Equal(source.DeviceKeys[i]) {
			t.Fatal("key snapshot changed value")
		}
		if k == source.DeviceKeys[i] || k.X == source.DeviceKeys[i].X || k.Y == source.DeviceKeys[i].Y {
			t.Fatal("snapshot aliases registry key")
		}
		k.X.SetInt64(0)
		k.Y.SetInt64(0)
	}
	copy.DeviceKeys[0] = nil
	if source.DeviceKeys[0] == nil || !source.DeviceKeys[0].Equal(&key(8).PublicKey) || !source.DeviceKeys[1].Equal(&key(9).PublicKey) {
		t.Fatal("snapshot mutation changed registry keys")
	}
}

func TestChallengeRetriesOneCollisionThenSucceeds(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	first := challenge(t, f.r, Binding{GrantID: g}, Register)
	fresh := bytes.Repeat([]byte{99}, 32)
	originalRandom := f.r.config.Random
	f.r.config.Random = bytes.NewReader(append(bytes.Clone(first), fresh...))
	got, err := f.r.Challenge(Binding{GrantID: g}, Register)
	if err != nil || !bytes.Equal(got, fresh) {
		t.Fatalf("collision did not retry to fresh challenge: %x, %v", got, err)
	}
	f.r.config.Random = originalRandom
	// The collided entry remains usable; retry must not replace it.
	cd, ao := registration(1, first)
	if _, _, err := f.r.FinishEnrollment(g, "lane-1", first, cd, ao); err != nil {
		t.Fatal("retry overwrote original challenge", err)
	}
}
