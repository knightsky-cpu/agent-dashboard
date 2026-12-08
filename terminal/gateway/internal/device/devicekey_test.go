package device

import (
	"bytes"
	"crypto/elliptic"
	"encoding/base64"
	"testing"
	"time"
)

func keyMessage(c string, ch []byte) []byte {
	return []byte("lab-term-devicekey-v1\n" + c + "\n" + origin + "\n" + base64.RawURLEncoding.EncodeToString(ch))
}
func addKey(t testing.TB, f *fixture, sid string, seed byte) {
	t.Helper()
	ch := challenge(t, f.r, Binding{SessionID: sid}, DeviceKey)
	k := key(seed)
	pub := elliptic.Marshal(k.Curve, k.X, k.Y)
	if e := f.r.AddDeviceKey(sid, ch, pub, sign(k, keyMessage("register", ch))); e != nil {
		t.Fatal(e)
	}
}
func TestDeviceKeyRegistrationAndStepUp(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	f.clock.Advance(6 * time.Minute)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
	k := key(8)
	pub := elliptic.Marshal(k.Curve, k.X, k.Y)
	next, e := f.r.DeviceKeyStepUp(s.ID, ch, pub, sign(k, keyMessage("assert", ch)))
	if e != nil {
		t.Fatal(e)
	}
	if next.ID == s.ID || f.sessions.Allowed(s.ID) || !f.r.StepUpFresh(next.ID, 5*time.Minute) {
		t.Fatal("device-key step-up did not rotate")
	}
	if _, e := f.r.DeviceKeyStepUp(next.ID, ch, pub, sign(k, keyMessage("assert", ch))); e == nil {
		t.Fatal("reused device-key challenge")
	}
}
func TestDeviceKeyCapAndFreshness(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	addKey(t, f, s.ID, 9)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
	k := key(10)
	if e := f.r.AddDeviceKey(s.ID, ch, elliptic.Marshal(k.Curve, k.X, k.Y), sign(k, keyMessage("register", ch))); e == nil {
		t.Fatal("third key accepted")
	}
	for _, age := range []time.Duration{-1, 5 * time.Minute, 5*time.Minute + time.Nanosecond} {
		t.Run(age.String(), func(t *testing.T) {
			f := setup(t)
			_, s := enroll(t, f, 1)
			if age >= 0 {
				s = step(t, f, s, 1, 1)
				f.clock.Advance(age)
			}
			ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
			k := key(8)
			e := f.r.AddDeviceKey(s.ID, ch, elliptic.Marshal(k.Curve, k.X, k.Y), sign(k, keyMessage("register", ch)))
			if (e == nil) != (age >= 0 && age <= 5*time.Minute) {
				t.Fatal("key addition freshness", e)
			}
		})
	}
}
func TestDeviceKeyRefusals(t *testing.T) {
	for _, operation := range []string{"register", "assert"} {
		for _, mode := range []string{"other device", "wrong session", "wrong ceremony", "expired", "ended", "revoked", "killed", "signature", "trailing DER", "bad DER", "compressed", "off curve", "length", "other key", "origin", "ceremony", "version", "challenge", "newline", "duplicate"} {
			if mode == "duplicate" && operation == "assert" {
				continue
			}
			t.Run(operation+"/"+mode, func(t *testing.T) {
				f := setup(t)
				d, s := enroll(t, f, 1)
				_, other := enroll(t, f, 2)
				s = step(t, f, s, 1, 1)
				k := key(8)
				pub := elliptic.Marshal(k.Curve, k.X, k.Y)
				if operation == "assert" || mode == "duplicate" {
					addKey(t, f, s.ID, 8)
				}
				if mode == "other device" {
					other = step(t, f, other, 2, 1)
					addKey(t, f, other.ID, 9)
					k = key(9)
					pub = elliptic.Marshal(k.Curve, k.X, k.Y)
				}
				b := Binding{SessionID: s.ID}
				c := DeviceKey
				if mode == "wrong session" {
					b.SessionID = other.ID
				}
				if mode == "wrong ceremony" {
					c = Assert
				}
				ch := challenge(t, f.r, b, c)
				message := keyMessage(operation, ch)
				switch mode {
				case "origin":
					message = bytes.ReplaceAll(message, []byte(origin), []byte(origin+"/"))
				case "ceremony":
					message = keyMessage(map[string]string{"register": "assert", "assert": "register"}[operation], ch)
				case "version":
					message[0] ^= 1
				case "challenge":
					message = keyMessage(operation, bytes.Repeat([]byte{92}, 32))
				case "newline":
					message = append(message, '\n')
				}
				sig := sign(k, message)
				switch mode {
				case "expired":
					f.clock.Advance(2 * time.Minute)
				case "ended":
					f.sessions.Revoke(s.ID)
				case "revoked":
					_ = f.r.Revoke(s.ID, d.ID)
				case "killed":
					f.r.Kill()
				case "signature":
					sig[0] ^= 1
				case "trailing DER":
					sig = append(sig, 0)
				case "bad DER":
					sig = []byte{0x30, 6, 2, 1, 0xff, 2, 1, 1}
				case "compressed":
					pub = elliptic.MarshalCompressed(k.Curve, k.X, k.Y)
				case "off curve":
					pub = append([]byte{4}, make([]byte, 64)...)
				case "length":
					pub = pub[:64]
				case "other key":
					other := key(11)
					sig = sign(other, message)
				}
				var e error
				if operation == "register" {
					e = f.r.AddDeviceKey(s.ID, ch, pub, sig)
				} else {
					_, e = f.r.DeviceKeyStepUp(s.ID, ch, pub, sig)
				}
				if mode == "other device" && operation == "register" {
					if e != nil {
						t.Fatal("new public key with own proof is valid", e)
					}
					return
				}
				if e == nil {
					t.Fatal("invalid device-key ceremony accepted")
				}
			})
		}
	}
}
