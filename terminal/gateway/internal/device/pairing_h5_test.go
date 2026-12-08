package device

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
)

// Pass H5d: review 127's pairing gaps, F1 to F8.

// F1: a newly paired session is rotated for pairing, not stepped up. It cannot
// mint a code, or do anything else that needs a fresh step-up, until it steps up.
func TestPairedSessionIsNotSteppedUp(t *testing.T) {
	for _, dk := range []bool{false, true} {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		g := pairingGrant(t, f, s.ID)
		ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
		_, next, e := finishPair(t, f, g, "", ch, 2, dk)
		if e != nil {
			t.Fatal(e)
		}
		if !next.StepUp.IsZero() || f.r.StepUpFresh(next.ID, time.Hour) {
			t.Fatal("a newly paired session is stepped up")
		}
		if _, e := minter(t, f.r).MintPairingCode(next.ID); e == nil {
			t.Fatal("a newly paired session minted a code without a step-up")
		}
	}
}

// F2: the code scan compares only in constant time. No plain comparison may
// touch the typed value or a code inside the scan, and the outstanding codes
// are never looked up by the typed value (a map lookup is not constant time).
func TestPairingScanHasNoPlainComparison(t *testing.T) {
	file, e := parser.ParseFile(token.NewFileSet(), "pairing.go", nil, 0)
	if e != nil {
		t.Fatal(e)
	}
	mentions := func(n ast.Node, names map[string]bool) bool {
		found := false
		ast.Inspect(n, func(n ast.Node) bool {
			if id, ok := n.(*ast.Ident); ok && names[id.Name] {
				found = true
			}
			return !found
		})
		return found
	}
	scanned := false
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "RedeemPairingCodeFrom" {
			continue
		}
		typed := map[string]bool{fn.Type.Params.List[0].Names[0].Name: true, "candidate": true}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			if ix, ok := n.(*ast.IndexExpr); ok {
				if sel, ok := ix.X.(*ast.SelectorExpr); ok && sel.Sel.Name == "codes" && mentions(ix.Index, typed) {
					t.Error("outstanding codes looked up by the typed value")
				}
			}
			loop, ok := n.(*ast.RangeStmt)
			if !ok {
				return true
			}
			if sel, ok := loop.X.(*ast.SelectorExpr); !ok || sel.Sel.Name != "codes" {
				return true
			}
			scanned = true
			inLoop := map[string]bool{"candidate": true}
			for name := range typed {
				inLoop[name] = true
			}
			if k, ok := loop.Key.(*ast.Ident); ok {
				inLoop[k.Name] = true
			}
			if v, ok := loop.Value.(*ast.Ident); ok && v != nil {
				inLoop[v.Name] = true
			}
			ast.Inspect(loop.Body, func(n ast.Node) bool {
				switch x := n.(type) {
				case *ast.BinaryExpr:
					switch x.Op {
					case token.EQL, token.NEQ, token.LSS, token.GTR, token.LEQ, token.GEQ:
						if mentions(x.X, inLoop) || mentions(x.Y, inLoop) {
							t.Error("plain comparison of a code in the scan")
						}
					}
				case *ast.SwitchStmt:
					if x.Tag != nil && mentions(x.Tag, inLoop) {
						t.Error("switch on a code in the scan")
					}
				case *ast.CallExpr:
					if sel, ok := x.Fun.(*ast.SelectorExpr); ok {
						if pkg, ok := sel.X.(*ast.Ident); ok && (pkg.Name == "bytes" || pkg.Name == "strings") {
							t.Error("non-constant-time helper in the scan:", pkg.Name+"."+sel.Sel.Name)
						}
					}
				}
				return true
			})
			return false
		})
	}
	if !scanned {
		t.Fatal("outstanding-code scan missing")
	}
}

// F3: mint, redeem and finish each check and commit in one borrow. Queued
// calls (see queuedRegistryCalls) put a second caller, or Revoke or Kill,
// between a split check and its commit.
func TestPairingMintCapHoldsUnderQueuedContention(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		d, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		calls := make([]func() bool, 4)
		for i := range calls {
			calls[i] = func() bool { _, e := minter(t, f.r).MintPairingCode(s.ID); return e == nil }
		}
		if n := queuedRegistryWinners(t, f, calls...); n != 2 {
			t.Fatalf("round %d: the mint cap admitted %d codes", round, n)
		}
		f.r.with(func(st *registryState) {
			n := 0
			for _, c := range st.codes {
				if c.issuer == d.ID {
					n++
				}
			}
			if n != 2 {
				t.Errorf("round %d: %d codes outstanding for one issuer", round, n)
			}
		})
	}
}

func TestPairingMintNeverOutlivesIssuerInvalidation(t *testing.T) {
	for _, control := range []string{"self revoke", "kill"} {
		t.Run(control, func(t *testing.T) {
			for round := range 20 {
				f := setup(t)
				d, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				var code string
				queuedRegistryCalls(t, f,
					func() { code, _ = minter(t, f.r).MintPairingCode(s.ID) },
					func() {
						if control == "kill" {
							f.r.Kill()
						} else if e := f.r.Revoke(s.ID, d.ID); e != nil {
							t.Error(e)
						}
					},
				)
				f.r.with(func(st *registryState) {
					if len(st.codes) != 0 {
						t.Errorf("round %d: a code outlived %s", round, control)
					}
				})
				if control == "kill" {
					f.r.ClearKill()
				}
				if code != "" {
					if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
						t.Fatalf("round %d: a code minted across %s redeemed", round, control)
					}
				}
			}
		})
	}
}

func TestPairingCodeRedeemsOnceUnderQueuedContention(t *testing.T) {
	for round := range 20 {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		code := mint(t, f, s.ID)
		calls := make([]func() bool, 4)
		for i := range calls {
			calls[i] = func() bool { _, e := redeemer(t, f.r).RedeemPairingCode(code); return e == nil }
		}
		if n := queuedRegistryWinners(t, f, calls...); n != 1 {
			t.Fatalf("round %d: one code redeemed %d times", round, n)
		}
		f.r.with(func(st *registryState) {
			if len(st.grants) != 1 {
				t.Errorf("round %d: %d grants from one code", round, len(st.grants))
			}
		})
	}
}

func TestPairingGrantPairsOnceUnderQueuedContention(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for round := range 20 {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			g := pairingGrant(t, f, s.ID)
			a := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
			b := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
			n := queuedRegistryWinners(t, f,
				func() bool { _, _, e := finishPair(t, f, g, "", a, 2, dk); return e == nil },
				func() bool { _, _, e := finishPair(t, f, g, "", b, 3, dk); return e == nil },
			)
			if n != 1 {
				t.Fatalf("round %d: one pairing grant paired %d devices", round, n)
			}
			f.r.with(func(st *registryState) {
				if len(st.devices) != 2 {
					t.Errorf("round %d: %d devices after one pairing", round, len(st.devices))
				}
			})
		}
	}
}

// A pairing never commits after Kill, or after its issuer's revocation, has
// committed. The control's own save is the reference (see saveWatch).
func TestPairingNeverCommitsAfterTheInvalidation(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for _, control := range []string{"issuer revoke", "kill"} {
			t.Run(string(pairingCeremony(dk))+"/"+control, func(t *testing.T) {
				for round := range 20 {
					f := setup(t)
					issuer, s := enroll(t, f, 1)
					s = step(t, f, s, 1, 1)
					g := pairingGrant(t, f, s.ID)
					ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
					mark := savedRevoked(issuer.ID)
					if control == "kill" {
						mark = savedKilled
					}
					w := watchSaves(t, f, mark)
					var next string
					queuedRegistryCalls(t, f,
						func() { _, item, _ := finishPair(t, f, g, "", ch, 2, dk); next = item.ID },
						func() {
							if control == "kill" {
								f.r.Kill()
							} else if e := f.r.Revoke(s.ID, issuer.ID); e != nil {
								t.Error(e)
							}
						},
					)
					want := w.held(t, "device count", savedDeviceCount)
					f.r.with(func(st *registryState) {
						if len(st.devices) != want {
							t.Errorf("round %d: a device paired after %s: %d -> %d", round, control, want, len(st.devices))
						}
					})
					if control == "kill" && f.sessions.Allowed(next) {
						t.Fatalf("round %d: a paired session survived Kill", round)
					}
				}
			})
		}
	}
}

// F4: revoking one issuer cancels only that issuer's codes, grants and
// mid-ceremony challenges. Another issuer's pairing carries on.
func TestIssuerRevocationLeavesOtherIssuersPairing(t *testing.T) {
	for _, dk := range []bool{false, true} {
		f := setup(t)
		a, sa := enroll(t, f, 1)
		sa = step(t, f, sa, 1, 1)
		_, sb := enroll(t, f, 2)
		sb = step(t, f, sb, 2, 1)
		ga := pairingGrant(t, f, sa.ID)
		cha := challenge(t, f.r, Binding{GrantID: ga}, pairingCeremony(dk))
		codeA := mint(t, f, sa.ID)
		gb := pairingGrant(t, f, sb.ID)
		chb := challenge(t, f.r, Binding{GrantID: gb}, pairingCeremony(dk))
		codeB := mint(t, f, sb.ID)
		if e := f.r.Revoke(sa.ID, a.ID); e != nil {
			t.Fatal(e)
		}
		if _, e := redeemer(t, f.r).RedeemPairingCode(codeA); e == nil {
			t.Fatal("the revoked issuer's code redeemed")
		}
		if _, _, e := finishPair(t, f, ga, "", cha, 3, dk); e == nil {
			t.Fatal("the revoked issuer's grant paired")
		}
		if _, _, e := finishPair(t, f, gb, "", chb, 4, dk); e != nil {
			t.Fatal("another issuer's mid-ceremony pairing was cancelled", e)
		}
		redeem(t, f, codeB)
	}
}

// F5: Kill and Reset restart the failure count, not only the lockout.
func TestPairingFailureCountRestartsAfterKillOrReset(t *testing.T) {
	for _, control := range []string{"kill", "reset"} {
		t.Run(control, func(t *testing.T) {
			f := setup(t)
			d, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			for range 3 {
				if _, e := redeemer(t, f.r).RedeemPairingCode("bad"); e == nil {
					t.Fatal("bad code accepted")
				}
			}
			if control == "kill" {
				f.r.Kill()
				f.r.ClearKill()
				// Kill ended the session; the same device signs in again.
				again, e := f.sessions.Create(d.ID)
				if e != nil {
					t.Fatal(e)
				}
				s = step(t, f, again, 1, 2)
			} else {
				if e := f.r.Reset(); e != nil {
					t.Fatal(e)
				}
				_, s = enroll(t, f, 2)
				s = step(t, f, s, 2, 1)
			}
			code := mint(t, f, s.ID)
			// Four more failures: a fresh count is at 4, short of the lockout.
			for range 4 {
				if _, e := redeemer(t, f.r).RedeemPairingCode("bad"); e == nil {
					t.Fatal("bad code accepted")
				}
			}
			redeem(t, f, code)
		})
	}
}

// F6: the paired device handed back is a copy, and its ID is a tombstone that
// is never minted again, even after Reset.
func TestPairedDeviceIsACopyAndItsIDIsNeverReused(t *testing.T) {
	for _, dk := range []bool{false, true} {
		f := setup(t)
		_, s := enroll(t, f, 1)
		s = step(t, f, s, 1, 1)
		g := pairingGrant(t, f, s.ID)
		ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
		paired, next, e := finishPair(t, f, g, "", ch, 2, dk)
		if e != nil {
			t.Fatal(e)
		}
		if dk {
			paired.DeviceKeys[0].X.SetInt64(1)
			ch = challenge(t, f.r, Binding{SessionID: next.ID}, DeviceKey)
			k := key(2)
			if _, e := f.r.DeviceKeyStepUp(next.ID, ch, marshalKey(&k.PublicKey), sign(k, keyMessage("assert", ch))); e != nil {
				t.Fatal("changing the returned device changed the registry's key", e)
			}
		} else {
			paired.Passkeys[0].SignCount = 1000
			paired.Passkeys[0].ID[0] ^= 0xff
			if ids := f.r.CredentialIDs(paired.ID); len(ids) != 1 || !bytes.Equal(ids[0], bytes.Repeat([]byte{2}, 16)) {
				t.Fatal("changing the returned device changed the registry's credential ID")
			}
			step(t, f, next, 2, 1)
		}
		if e := f.r.Reset(); e != nil {
			t.Fatal(e)
		}
		raw, e := base64.RawURLEncoding.DecodeString(paired.ID)
		if e != nil || len(raw) != 16 {
			t.Fatal("unexpected device ID shape", e)
		}
		g = f.grant(t)
		ch = challenge(t, f.r, Binding{GrantID: g}, Register)
		cd, ao := registration(3, ch)
		// The next device ID drawn is the paired device's own; the tombstone
		// must force a second draw.
		f.r.config.Random = io.MultiReader(bytes.NewReader(raw), &seededReader{n: 4242})
		d, _, e := f.r.FinishEnrollment(g, "lane-3", ch, cd, ao)
		if e != nil {
			t.Fatal(e)
		}
		if d.ID == paired.ID {
			t.Fatal("a paired device's ID was reused after Reset")
		}
	}
}

// F7: the mint lockout boundary and the defence-in-depth rechecks.
func TestPairingMintLockoutBoundary(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	for range 5 {
		_, _ = redeemer(t, f.r).RedeemPairingCode("bad")
	}
	f.clock.Advance(2*time.Minute - time.Nanosecond)
	if _, e := minter(t, f.r).MintPairingCode(s.ID); e == nil {
		t.Fatal("mint during the last nanosecond of the lockout")
	}
	f.clock.Advance(time.Nanosecond)
	mint(t, f, s.ID)
}

// The sweep and the expiry check read the clock separately; a code that
// expires between them is refused.
func TestPairingRedeemRechecksExpiryAfterSweep(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	code := mint(t, f, s.ID)
	f.clock.Advance(2*time.Minute - time.Nanosecond)
	calls := 0
	f.r.config.Now = func() time.Time {
		calls++
		if calls == 2 {
			f.clock.Advance(time.Nanosecond)
		}
		return f.clock.Now()
	}
	if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
		t.Fatal("a code that expired after the sweep redeemed")
	}
}

// Revocation and Reset already cancel an issuer's codes and grants; the
// redemption and grant checks refuse them again if one were ever left behind.
func TestPairingRefusesLeftoverCapabilitiesOfARevokedIssuer(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	if e := f.r.Revoke(s.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		until := f.clock.Now().Add(2 * time.Minute)
		st.codes["123456"] = pairingCode{issuer: d.ID, expires: until}
		st.codes["654321"] = pairingCode{issuer: "missing", expires: until}
		st.grants[sha256.Sum256([]byte("leftover"))] = grant{expires: f.clock.Now().Add(10 * time.Minute), issuer: d.ID}
	})
	for _, code := range []string{"123456", "654321"} {
		if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
			t.Fatalf("code %s of a revoked or missing issuer redeemed", code)
		}
	}
	for _, c := range []Ceremony{Register, DeviceKey} {
		if _, e := f.r.Challenge(Binding{GrantID: "leftover"}, c); e == nil {
			t.Fatal("a revoked issuer's grant issued a challenge")
		}
	}
}

// A new pairing grant never replaces a live one when entropy repeats.
func TestPairingGrantTokenCollisionRetries(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	first := pairingGrant(t, f, s.ID)
	code := mint(t, f, s.ID)
	raw, e := base64.RawURLEncoding.DecodeString(first)
	if e != nil || len(raw) != 32 {
		t.Fatal("unexpected grant shape", e)
	}
	f.r.config.Random = io.MultiReader(bytes.NewReader(raw), &seededReader{n: 4343})
	second := redeem(t, f, code)
	if second == first {
		t.Fatal("a redemption reused a live grant")
	}
	challenge(t, f.r, Binding{GrantID: first}, Register)
	challenge(t, f.r, Binding{GrantID: second}, Register)
}

// F8: the refusal reasons that review 127 found unmapped by any test.
func TestPairingRefusalReasons(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	mint(t, f, s.ID)
	mint(t, f, s.ID)
	_, e := minter(t, f.r).MintPairingCode(s.ID)
	if got := auditReason(e); got != audit.PairingLimit || reasonName(t, got) != "pairing_limit" {
		t.Fatal("a third code's refusal reason", e, got)
	}
	if auditReason(errors.New("device: pairing refused")) != audit.DeviceRefused {
		t.Fatal("pairing refused reason")
	}

	f.clock.Advance(2 * time.Minute) // The two codes expire; the step-up is still fresh.
	var out bytes.Buffer
	l, e := audit.New(&out, f.clock.Now, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
	if e != nil {
		t.Fatal(e)
	}
	f.r.config.Audit = l
	// A redemption refused by entropy, then one refused while killed.
	code := mint(t, f, s.ID)
	f.r.config.Random = bytes.NewReader(nil)
	if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
		t.Fatal("redeemed without entropy")
	}
	f.r.Kill()
	if _, e := redeemer(t, f.r).RedeemPairingCode(code); e == nil {
		t.Fatal("redeemed while killed")
	}
	var reasons []string
	for _, line := range bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n")) {
		var ev map[string]any
		if e := json.Unmarshal(line, &ev); e != nil {
			t.Fatal(e)
		}
		if ev["kind"] == "pairing_redemption_failed" {
			r, _ := ev["reason"].(string)
			reasons = append(reasons, r)
		}
	}
	want := []string{reasonName(t, audit.DeviceEntropy), reasonName(t, audit.Killed)}
	if len(reasons) != 2 || reasons[0] != want[0] || reasons[1] != want[1] {
		t.Fatalf("redemption refusal reasons %v, want %v", reasons, want)
	}
}
