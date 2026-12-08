package device

import (
	"bytes"
	"io"
	"strconv"
	"testing"
	"time"
)

type mintAPI interface{ MintPairingCode(string) (string, error) }

func minter(t testing.TB, r *Registry) mintAPI {
	t.Helper()
	m, ok := any(r).(mintAPI)
	if !ok {
		t.Fatal("registry has no pairing-code mint operation")
	}
	return m
}
func mint(t testing.TB, f *fixture, sid string) string {
	t.Helper()
	code, err := minter(t, f.r).MintPairingCode(sid)
	if err != nil {
		t.Fatal(err)
	}
	return code
}
func TestPairingMintFreshnessAndRefusals(t *testing.T) {
	for _, mode := range []string{"fresh", "missing step", "limit", "past", "future", "ended", "revoked", "killed", "unknown", "entropy"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			d, s := enroll(t, f, 1)
			if mode != "missing step" {
				s = step(t, f, s, 1, 1)
			}
			switch mode {
			case "limit":
				f.clock.Advance(5 * time.Minute)
			case "past":
				f.clock.Advance(5*time.Minute + time.Nanosecond)
			case "future":
				f.clock.Advance(-time.Nanosecond)
			case "ended":
				f.sessions.Revoke(s.ID)
			case "revoked":
				if err := f.r.Revoke(s.ID, d.ID); err != nil {
					t.Fatal(err)
				}
			case "killed":
				f.r.Kill()
			case "unknown":
				s.ID = "missing"
			case "entropy":
				f.r.config.Random = bytes.NewReader(nil)
			}
			code, err := minter(t, f.r).MintPairingCode(s.ID)
			valid := mode == "fresh" || mode == "limit"
			if (err == nil) != valid {
				t.Fatalf("mint error=%v", err)
			}
			if valid {
				if len(code) != 6 {
					t.Fatal("code length")
				}
				for _, c := range code {
					if c < '0' || c > '9' {
						t.Fatal("nondecimal code")
					}
				}
			} else if code != "" {
				t.Fatal("failed mint returned value")
			}
		})
	}
}
func TestPairingMintDeviceCapAndExpiry(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	first := mint(t, f, s.ID)
	second := mint(t, f, s.ID)
	if first == second {
		t.Fatal("live code collision")
	}
	other, err := f.sessions.Create(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	other = step(t, f, other, 1, 2)
	if _, err = minter(t, f.r).MintPairingCode(other.ID); err == nil {
		t.Fatal("third code on same device accepted")
	}
	_, next := enroll(t, f, 2)
	next = step(t, f, next, 2, 1)
	mint(t, f, next.ID)
	f.clock.Advance(2*time.Minute - time.Nanosecond)
	if _, err = minter(t, f.r).MintPairingCode(s.ID); err == nil {
		t.Fatal("cap released early")
	}
	f.clock.Advance(time.Nanosecond)
	mint(t, f, s.ID)
}
func TestPairingMintRejectionAndCollision(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	// 0xfffff is outside the million-value range; the next sample is 42.
	f.r.config.Random = bytes.NewReader([]byte{15, 255, 255, 0, 0, 42})
	if got := mint(t, f, s.ID); got != "000042" {
		t.Fatalf("rejection sampling=%s", got)
	}
	f.r.config.Random = bytes.NewReader([]byte{0, 0, 42, 0, 0, 43})
	if got := mint(t, f, s.ID); got != "000043" {
		t.Fatal("collision not retried")
	}
	f.clock.Advance(2 * time.Minute)
	f.r.config.Random = bytes.NewReader(bytes.Repeat([]byte{255}, 384))
	if _, err := minter(t, f.r).MintPairingCode(s.ID); err == nil {
		t.Fatal("unbounded or accepted rejected entropy")
	}
}

// Enumerate the entire 20-bit source space, then provide one accepted sentinel.
// Accepted codes must each occur once, and rejected draws must consume entropy.
type pairingCounter struct{ n, reads int }

func (r *pairingCounter) Read(p []byte) (int, error) {
	if len(p) != 3 {
		return 0, io.ErrUnexpectedEOF
	}
	n := r.n
	if n >= 1<<20 {
		n = 0
	}
	r.n++
	r.reads++
	p[0] = byte(n >> 16)
	p[1] = byte(n >> 8)
	p[2] = byte(n)
	return 3, nil
}

type redeemAPI interface{ RedeemPairingCode(string) (string, error) }

func redeemer(t testing.TB, r *Registry) redeemAPI {
	t.Helper()
	p, ok := any(r).(redeemAPI)
	if !ok {
		t.Fatal("registry has no pairing-code redemption")
	}
	return p
}
func redeem(t testing.TB, f *fixture, code string) string {
	t.Helper()
	g, err := redeemer(t, f.r).RedeemPairingCode(code)
	if err != nil {
		t.Fatal(err)
	}
	if g == "" {
		t.Fatal("empty grant")
	}
	return g
}
func TestPairingRedeemSingleUseAndExpiry(t *testing.T) {
	for _, age := range []time.Duration{2*time.Minute - time.Nanosecond, 2 * time.Minute, 2*time.Minute + time.Nanosecond} {
		t.Run(age.String(), func(t *testing.T) {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			code := mint(t, f, s.ID)
			f.clock.Advance(age)
			g, err := redeemer(t, f.r).RedeemPairingCode(code)
			if (err == nil) != (age < 2*time.Minute) {
				t.Fatalf("code deadline: %v", err)
			}
			if err == nil {
				challenge(t, f.r, Binding{GrantID: g}, Register)
			}
			if _, err := redeemer(t, f.r).RedeemPairingCode(code); err == nil {
				t.Fatal("code redeemed twice")
			}
		})
	}
}
func TestPairingLockoutAndSuccessReset(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	code := mint(t, f, s.ID)
	other := mint(t, f, s.ID)
	for range 4 {
		if _, e := redeemer(t, f.r).RedeemPairingCode("x"); e == nil {
			t.Fatal("bad code accepted")
		}
	}
	redeem(t, f, code) // A success clears the previous four failures.
	for range 4 {
		if _, e := redeemer(t, f.r).RedeemPairingCode("bad"); e == nil {
			t.Fatal("bad code accepted")
		}
	}
	redeem(t, f, other)
	code = mint(t, f, s.ID)
	other = mint(t, f, s.ID)
	_, second := enroll(t, f, 2)
	second = step(t, f, second, 2, 1)
	third := mint(t, f, second.ID)
	var refusal string
	for i := 0; i < 5; i++ {
		_, e := redeemer(t, f.r).RedeemPairingCode("wrong")
		if e == nil {
			t.Fatal("bad code accepted")
		}
		if i == 0 {
			refusal = e.Error()
		} else if e.Error() != refusal {
			t.Fatal("failure reveals state")
		}
	}
	f.r.with(func(st *registryState) {
		if len(st.codes) != 0 {
			t.Error("lockout retained outstanding codes")
		}
	})
	for _, bad := range []string{code, other, third, "", "00000", "0000000", "１２３４５６", "wrong"} {
		_, e := redeemer(t, f.r).RedeemPairingCode(bad)
		if e == nil || e.Error() != refusal {
			t.Fatal("lockout reveals state")
		}
	}
	if _, e := minter(t, f.r).MintPairingCode(s.ID); e == nil {
		t.Fatal("mint during lockout")
	}
	f.clock.Advance(2*time.Minute - time.Nanosecond)
	if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
		t.Fatal("early lockout release")
	}
	f.r.with(func(st *registryState) {
		if st.failures != 5 {
			t.Error("redemption lockout released early")
		}
	})
	f.clock.Advance(time.Nanosecond)
	// Canceled codes stay dead; the first post-lockout attempt is counted afresh.
	if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
		t.Fatal("canceled code revived")
	}
	code = mint(t, f, s.ID)
	redeem(t, f, code)
}
func TestPairingRedeemRefusalsAndReset(t *testing.T) {
	for _, mode := range []string{"revoked", "killed", "clear kill", "reset", "entropy"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			d, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			code := mint(t, f, s.ID)
			switch mode {
			case "revoked":
				if e := f.r.Revoke(s.ID, d.ID); e != nil {
					t.Fatal(e)
				}
			case "killed":
				f.r.Kill()
			case "clear kill":
				f.r.Kill()
				f.r.ClearKill()
			case "reset":
				if e := f.r.Reset(); e != nil {
					t.Fatal(e)
				}
			case "entropy":
				f.r.config.Random = bytes.NewReader(nil)
			}
			if g, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil || g != "" {
				t.Fatal("invalid redemption")
			}
			if mode == "reset" || mode == "clear kill" {
				// ClearKill/Reset also discard lockout state.
				_, next := enroll(t, f, 2)
				next = step(t, f, next, 2, 1)
				redeem(t, f, mint(t, f, next.ID))
			}
		})
	}
}
func TestPairingUniformSourceSpace(t *testing.T) {
	r := &pairingCounter{}
	// Every admissible source value occurs exactly once, in order.
	for want := 0; want < 1000000; want++ {
		code, e := pairingDigits(r)
		if e != nil {
			t.Fatal(e)
		}
		got, e := strconv.Atoi(code)
		if e != nil || got != want || len(code) != 6 {
			t.Fatalf("sample %d=%s", want, code)
		}
	}
	// One complete rejected tail cannot yield a code. An unguarded modulo
	// implementation would immediately return a biased 000000 here.
	if code, e := pairingDigits(r); e == nil || code != "" {
		t.Fatal("rejected tail yielded code")
	}
	if r.reads != 1000000+128 {
		t.Fatal("rejection did not consume full samples")
	}
	r.n = (1 << 20) - 1
	if code, e := pairingDigits(r); e != nil || code != "000000" || r.n != (1<<20)+1 {
		t.Fatal("last rejected value or first accepted value", code, e)
	}
}
func TestPairingResetDropsExistingLockout(t *testing.T) {
	for _, kill := range []bool{false, true} {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		for range 5 {
			_, _ = redeemer(t, f.r).RedeemPairingCode("bad")
		}
		if kill {
			f.r.Kill()
			f.r.ClearKill()
		} else {
			if e := f.r.Reset(); e != nil {
				t.Fatal(e)
			}
		}
		_, next := enroll(t, f, 2)
		next = step(t, f, next, 2, 1)
		redeem(t, f, mint(t, f, next.ID))
	}
}
