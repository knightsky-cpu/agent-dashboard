package device

import (
	"bytes"
	"crypto/elliptic"
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
	"time"
)

func TestPairingProofFailureBurnsGrantAndAllChallenges(t *testing.T) {
	for _, dk := range []bool{false, true} {
		for _, mode := range []string{"invalid proof", "origin", "label", "duplicate revoked"} {
			t.Run(string(pairingCeremony(dk))+mode, func(t *testing.T) {
				f := setup(t)
				_, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				if mode == "duplicate revoked" {
					d, old := enroll(t, f, 2)
					if dk {
						old = step(t, f, old, 2, 1)
						addKey(t, f, old.ID, 2)
					}
					if e := f.r.Revoke(old.ID, d.ID); e != nil {
						t.Fatal(e)
					}
				}
				g := pairingGrant(t, f, s.ID)
				ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
				other := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(dk))
				label := ""
				if mode == "label" {
					label = string(bytes.Repeat([]byte{'a'}, 41))
				}
				var e error
				if dk {
					k := key(2)
					pub := elliptic.Marshal(k.Curve, k.X, k.Y)
					message := keyMessage("register", ch)
					if mode == "origin" {
						message = bytes.ReplaceAll(message, []byte(origin), []byte(origin+"/"))
					}
					sig := sign(k, message)
					if mode == "invalid proof" {
						sig = append(sig, 0)
					}
					_, _, e = pairer(t, f.r).FinishPairingKey(g, label, ch, pub, sig)
				} else {
					cd, ao := registration(2, ch)
					if mode == "origin" {
						cd = bytes.ReplaceAll(cd, []byte(origin), []byte(origin+"/"))
					}
					if mode == "invalid proof" {
						ao = []byte{0xa0}
					}
					_, _, e = pairer(t, f.r).FinishPairing(g, label, ch, cd, ao)
				}
				if e == nil {
					t.Fatal("invalid proof accepted")
				}
				f.r.with(func(st *registryState) {
					if len(st.challenges) != 0 {
						t.Error("failed attempt retained sibling challenge before retry")
					}
				})
				if _, _, e = finishPair(t, f, g, "", other, 3, dk); e == nil {
					t.Fatal("failed attempt retained grant")
				}
				f.r.with(func(st *registryState) {
					if len(st.challenges) != 0 {
						t.Error("failed attempt retained sibling challenge")
					}
				})
			})
		}
	}
}
func TestPairingUnknownGrantDoesNotBurnChallenge(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	g := pairingGrant(t, f, s.ID)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(2, ch)
	if _, _, e := pairer(t, f.r).FinishPairing("", "", ch, cd, ao); e == nil {
		t.Fatal("empty grant")
	}
	if _, _, e := pairer(t, f.r).FinishPairing(g, "", ch, cd, ao); e != nil {
		t.Fatal("invalid grant burned challenge", e)
	}
}
func TestPairingGrantChallengeCapAndExpiry(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	g := pairingGrant(t, f, s.ID)
	for _, c := range []Ceremony{Register, DeviceKey, Register, DeviceKey} {
		challenge(t, f.r, Binding{GrantID: g}, c)
	}
	if _, e := f.r.Challenge(Binding{GrantID: g}, DeviceKey); e == nil {
		t.Fatal("fifth pairing challenge")
	}
	if _, e := f.r.Challenge(Binding{GrantID: g}, Assert); e == nil {
		t.Fatal("assert pairing grant")
	}
	f.clock.Advance(2 * time.Minute)
	challenge(t, f.r, Binding{GrantID: g}, DeviceKey)
	f.clock.Advance(8 * time.Minute)
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("expired pairing grant issued challenge")
	}
}
func TestPairingLookupUsesFullConstantTimeScan(t *testing.T) {
	file, e := parser.ParseFile(token.NewFileSet(), "pairing.go", nil, 0)
	if e != nil {
		t.Fatal(e)
	}
	found := false
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "RedeemPairingCodeFrom" {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			loop, ok := n.(*ast.RangeStmt)
			if !ok {
				return true
			}
			field, ok := loop.X.(*ast.SelectorExpr)
			if !ok || field.Sel.Name != "codes" {
				return true
			}
			comparisons := 0
			ast.Inspect(loop.Body, func(n ast.Node) bool {
				switch x := n.(type) {
				case *ast.ReturnStmt, *ast.BranchStmt:
					t.Error("early exit in code scan")
				case *ast.CallExpr:
					if sel, ok := x.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "ConstantTimeCompare" {
						if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "subtle" {
							comparisons++
						}
					}
				}
				return true
			})
			if comparisons != 1 {
				t.Error("scan must compare each code in constant time")
			}
			found = true
			return false
		})
	}
	if !found {
		t.Fatal("outstanding-code scan missing")
	}
}

func TestPairingKillGuardPrecedesClock(t *testing.T) {
	for _, mode := range []string{"mint", "redeem", "passkey", "key"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			f.r.Kill()
			f.r.config.Now = func() time.Time { t.Error("killed pairing reached clock"); return f.clock.Now() }
			switch mode {
			case "mint":
				_, _ = minter(t, f.r).MintPairingCode("unknown")
			case "redeem":
				_, _ = redeemer(t, f.r).RedeemPairingCode("000000")
			default:
				_, _, _ = finishPair(t, f, "unknown", "", nil, 2, mode == "key")
			}
		})
	}
}
func TestPairingRechecksGrantAfterSweep(t *testing.T) {
	for _, mode := range []string{"challenge", "passkey", "key"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			_, s := enroll(t, f, 1)
			s = step(t, f, s, 1, 1)
			g := pairingGrant(t, f, s.ID)
			f.clock.Advance(10*time.Minute - time.Nanosecond)
			ch := challenge(t, f.r, Binding{GrantID: g}, pairingCeremony(mode == "key"))
			calls := 0
			f.r.config.Now = func() time.Time {
				calls++
				if calls == 2 {
					f.clock.Advance(time.Nanosecond)
				}
				return f.clock.Now()
			}
			var e error
			if mode == "challenge" {
				_, e = f.r.Challenge(Binding{GrantID: g}, Register)
			} else {
				_, _, e = finishPair(t, f, g, "", ch, 2, mode == "key")
			}
			if e == nil {
				t.Fatal("grant expired after sweep accepted")
			}
		})
	}
}
func TestPairingMalformedInputDoesNotMatchLivePrefix(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	code := mint(t, f, s.ID)
	for _, typed := range []string{code + "0", code[:5], " " + code, code + "\n"} {
		if _, e := redeemer(t, f.r).RedeemPairingCode(typed); e == nil {
			t.Fatal("malformed code matched live prefix")
		}
	}
	redeem(t, f, code)
}
