package device

import (
	"fmt"
	"testing"
	"time"
)

// Audit fix gateway-3: each peer holds at most maxSignInPerSource sign-in
// challenges; the hub-wide cap of maxSignIn still holds across peers.
func TestFixSignInChallengesPerSource(t *testing.T) {
	f := setup(t)
	for i := 0; i < maxSignInPerSource; i++ {
		if _, e := f.r.SignInChallengeFrom(DeviceKey, "203.0.113.9"); e != nil {
			t.Fatal(i, e)
		}
	}
	if _, e := f.r.SignInChallengeFrom(Assert, "203.0.113.9"); e == nil || e.Error() != "device: challenge limit" {
		t.Fatal("one peer went over its share", e)
	}
	if _, e := f.r.SignInChallengeFrom(Assert, "203.0.113.2"); e != nil {
		t.Fatal("another peer was refused", e)
	}
	// The hub-wide cap: 16 in all, whoever holds them.
	held := maxSignInPerSource + 1
	for peer := 3; held < maxSignIn; peer++ {
		for j := 0; j < maxSignInPerSource && held < maxSignIn; j++ {
			if _, e := f.r.SignInChallengeFrom(DeviceKey, fmt.Sprintf("100.64.0.%d", peer)); e != nil {
				t.Fatal(held, e)
			}
			held++
		}
	}
	if _, e := f.r.SignInChallengeFrom(DeviceKey, "203.0.113.250"); e == nil {
		t.Fatal("the hub-wide cap is gone")
	}
	if _, e := f.r.SignInChallenge(DeviceKey); e == nil {
		t.Fatal("an in-process caller passed the hub-wide cap")
	}
	f.clock.Advance(2*time.Minute + time.Second)
	if _, e := f.r.SignInChallengeFrom(DeviceKey, "203.0.113.9"); e != nil {
		t.Fatal("expired challenges still count for their peer", e)
	}
}

// A challenge taken by its sign-in frees its peer's place at once.
func TestFixTakenSignInChallengeFreesItsPlace(t *testing.T) {
	f := setup(t)
	var last []byte
	for i := 0; i < maxSignInPerSource; i++ {
		ch, e := f.r.SignInChallengeFrom(DeviceKey, "203.0.113.9")
		if e != nil {
			t.Fatal(e)
		}
		last = ch
	}
	// A failed sign-in still uses its challenge up.
	if _, _, e := f.r.SignInWithKey(last, []byte("junk"), []byte("junk")); e == nil {
		t.Fatal("junk signed in")
	}
	if _, e := f.r.SignInChallengeFrom(DeviceKey, "203.0.113.9"); e != nil {
		t.Fatal("a used challenge kept its place", e)
	}
}
