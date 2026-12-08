package device

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"math"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

func TestInvalidGrantLeavesEveryChallengeUntouched(t *testing.T) {
	for _, invalid := range []string{"", "unknown", "used success", "used failure", "expired swept"} {
		for _, supplied := range []string{"none", "session", "grant"} {
			t.Run(invalid+"/"+supplied, func(t *testing.T) {
				f := setup(t)
				grantID := invalid
				switch invalid {
				case "used success":
					grantID = f.grant(t)
					ch := challenge(t, f.r, Binding{GrantID: grantID}, Register)
					cd, ao := registration(9, ch)
					if _, _, err := f.r.FinishEnrollment(grantID, "lane-9", ch, cd, ao); err != nil {
						t.Fatal(err)
					}
				case "used failure":
					grantID = f.grant(t)
					ch := challenge(t, f.r, Binding{GrantID: grantID}, Register)
					if _, _, err := f.r.FinishEnrollment(grantID, "lane-9", ch, nil, nil); err == nil {
						t.Fatal("fixture accepted invalid registration")
					}
				case "expired swept":
					grantID = f.grant(t)
					f.clock.Advance(10 * time.Minute)
					if _, err := f.r.Challenge(Binding{GrantID: grantID}, Register); err == nil {
						t.Fatal("fixture did not expire and sweep grant")
					}
				}
				_, s := enroll(t, f, 1)
				s = step(t, f, s, 1, 1)
				_, other := enroll(t, f, 2)
				b := Binding{SessionID: s.ID}
				assertCh := challenge(t, f.r, b, Assert)
				registerCh := challenge(t, f.r, b, Register)
				keyCh := challenge(t, f.r, b, DeviceKey)
				challenge(t, f.r, Binding{SessionID: other.ID}, Assert)
				g := f.grant(t)
				grantCh := challenge(t, f.r, Binding{GrantID: g}, Register)
				var presented []byte
				switch supplied {
				case "session":
					presented = registerCh
				case "grant":
					presented = grantCh
				}
				var before map[[32]byte]pending
				var grants map[[32]byte]grant
				f.r.with(func(st *registryState) { before = maps.Clone(st.challenges); grants = maps.Clone(st.grants) })
				if _, _, err := f.r.FinishEnrollment(grantID, "lane-3", presented, nil, nil); auditReason(err) != audit.DeviceGrant {
					t.Fatalf("invalid grant reason: %v", err)
				}
				f.r.with(func(st *registryState) {
					if !reflect.DeepEqual(before, st.challenges) || !reflect.DeepEqual(grants, st.grants) {
						t.Error("invalid grant changed pending capabilities")
					}
				})
				cd, ao := registration(3, registerCh)
				if err := f.r.AddPasskey(s.ID, registerCh, cd, ao); err != nil {
					t.Errorf("invalid grant burned session registration: %v", err)
				}
				k := key(8)
				pub := elliptic.Marshal(k.Curve, k.X, k.Y)
				if err := f.r.AddDeviceKey(s.ID, keyCh, pub, sign(k, keyMessage("register", keyCh))); err != nil {
					t.Errorf("invalid grant burned device-key registration: %v", err)
				}
				id, cd, ad, sig := assertion(1, assertCh, 2)
				if _, err := f.r.StepUp(s.ID, assertCh, id, cd, ad, sig); err != nil {
					t.Errorf("invalid grant burned assertion: %v", err)
				}
				cd, ao = registration(4, grantCh)
				if _, _, err := f.r.FinishEnrollment(g, "lane-3", grantCh, cd, ao); err != nil {
					t.Errorf("invalid grant burned another grant's challenge: %v", err)
				}
			})
		}
	}
}

func TestDeviceKeyUniqueAcrossActiveAndRevokedDevices(t *testing.T) {
	for _, revoked := range []bool{false, true} {
		for _, seed := range []byte{8, 9} {
			t.Run(strconv.FormatBool(revoked)+"/"+strconv.Itoa(int(seed)), func(t *testing.T) {
				f := setup(t)
				_, actor := enroll(t, f, 1)
				owner, old := enroll(t, f, 2)
				actor = step(t, f, actor, 1, 1)
				old = step(t, f, old, 2, 1)
				addKey(t, f, old.ID, 8)
				addKey(t, f, old.ID, 9)
				if revoked {
					if err := f.r.Revoke(old.ID, owner.ID); err != nil {
						t.Fatal(err)
					}
				}
				k := key(seed)
				pub := elliptic.Marshal(k.Curve, k.X, k.Y)
				ch := challenge(t, f.r, Binding{SessionID: actor.ID}, DeviceKey)
				if err := f.r.AddDeviceKey(actor.ID, ch, pub, sign(k, keyMessage("register", ch))); auditReason(err) != audit.DeviceDuplicateKey {
					t.Errorf("cross-device duplicate key accepted: %v", err)
				}
				ch = challenge(t, f.r, Binding{SessionID: actor.ID}, DeviceKey)
				if _, err := f.r.DeviceKeyStepUp(actor.ID, ch, pub, sign(k, keyMessage("assert", ch))); err == nil {
					t.Error("other device's key stepped up")
				}
				// A distinct key remains usable; a refused duplicate consumes no slot.
				addKey(t, f, actor.ID, 10)
				addKey(t, f, actor.ID, 11)
				if !revoked {
					ch = challenge(t, f.r, Binding{SessionID: old.ID}, DeviceKey)
					if _, err := f.r.DeviceKeyStepUp(old.ID, ch, pub, sign(k, keyMessage("assert", ch))); err != nil {
						t.Fatal(err)
					}
				}
			})
		}
	}
}

func TestGrantExpiryRecheckedAtUse(t *testing.T) {
	for _, operation := range []string{"challenge", "enroll"} {
		for _, delta := range []time.Duration{-time.Nanosecond, 0, time.Nanosecond} {
			t.Run(operation+"/"+delta.String(), func(t *testing.T) {
				f := setup(t)
				g := f.grant(t)
				expires := f.clock.Now().Add(10 * time.Minute)
				f.clock.Advance(9 * time.Minute)
				ch := challenge(t, f.r, Binding{GrantID: g}, Register)
				cd, ao := registration(1, ch)
				calls := 0
				f.r.config.Now = func() time.Time {
					calls++
					if calls == 1 {
						return expires.Add(-time.Nanosecond)
					}
					return expires.Add(delta)
				}
				var err error
				if operation == "challenge" {
					_, err = f.r.Challenge(Binding{GrantID: g}, Register)
				} else {
					_, _, err = f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
				}
				if delta < 0 {
					if err != nil {
						t.Fatal("live grant refused", err)
					}
				} else {
					if auditReason(err) != audit.DeviceGrant {
						t.Errorf("expired grant accepted at use: %v", err)
					}
					f.r.with(func(st *registryState) {
						if len(st.challenges) != 1 {
							t.Error("expired grant touched challenges")
						}
						if _, ok := st.challenges[sha256.Sum256(ch)]; !ok {
							t.Error("expired grant burned challenge")
						}
						if len(st.devices) != 0 {
							t.Error("expired grant created device")
						}
					})
				}
			})
		}
	}
}

// A missing map entry has a zero expiry. With an injected clock before zero,
// the explicit presence guard is required independently of the expiry guard.
func TestMissingGrantIsNotAZeroExpiryGrant(t *testing.T) {
	for _, operation := range []string{"challenge", "enroll"} {
		t.Run(operation, func(t *testing.T) {
			f := setup(t)
			f.clock.mu.Lock()
			f.clock.now = time.Time{}.Add(-time.Nanosecond)
			f.clock.mu.Unlock()
			var err error
			if operation == "challenge" {
				_, err = f.r.Challenge(Binding{GrantID: "unknown"}, Register)
			} else {
				_, err = f.r.BeginEnrollment("unknown")
				if auditReason(err) != audit.DeviceBootstrap {
					t.Fatal("bootstrap fixture", err)
				}
				_, _, err = f.r.FinishEnrollment("unknown", "lane-1", nil, nil, nil)
			}
			if auditReason(err) != audit.DeviceGrant {
				t.Fatal("missing grant was treated as a live zero-expiry grant", err)
			}
			f.r.with(func(st *registryState) {
				if len(st.challenges) != 0 || len(st.devices) != 0 || len(st.grants) != 0 {
					t.Error("missing grant created capabilities")
				}
			})
		})
	}
}

// Collect the verifier's actual closed vocabulary instead of a second list
// which could silently omit newly added refusal codes.
func TestVerifierFailLiteralsHaveDistinctAuditReasons(t *testing.T) {
	files, err := filepath.Glob("../webauthn/*.go")
	if err != nil || len(files) == 0 {
		t.Fatal("verifier files missing", err)
	}
	codes := map[string]bool{}
	for _, path := range files {
		if filepath.Ext(path) != ".go" || len(path) >= 8 && path[len(path)-8:] == "_test.go" {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		collectVerifierCodes(t, file, codes)
	}
	if len(codes) == 0 {
		t.Fatal("no verifier refusal codes collected")
	}
	seen := map[audit.Reason]string{}
	for code := range codes {
		t.Run(code, func(t *testing.T) {
			reason := auditReason(webauthn.Error{Code: code})
			if old, exists := seen[reason]; exists {
				t.Errorf("%s and %s share reason %v", old, code, reason)
			}
			seen[reason] = code
			var out bytes.Buffer
			log, err := audit.New(&out, nil, bytes.NewReader(bytes.Repeat([]byte{3}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			if err := log.Record(audit.StepUpRefused, "session-1", "device-1", audit.RootRoute, reason); err != nil {
				t.Fatal(err)
			}
			var event struct{ Reason string }
			if err := json.Unmarshal(out.Bytes(), &event); err != nil {
				t.Fatal(err)
			}
			if event.Reason != "webauthn_"+code {
				t.Errorf("%s mapped to %q", code, event.Reason)
			}
		})
	}
}

func TestNeverSteppedUpEvenWithHugeWindowOrZeroClock(t *testing.T) {
	for _, now := range []time.Time{time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), {}, time.Time{}.Add(time.Nanosecond)} {
		f := setup(t)
		f.clock.mu.Lock()
		f.clock.now = now
		f.clock.mu.Unlock()
		_, s := enroll(t, f, 1)
		for _, within := range []time.Duration{time.Duration(math.MaxInt64), 5 * time.Minute} {
			if f.r.StepUpFresh(s.ID, within) {
				t.Fatal("never-stepped-up session reported fresh", now, within)
			}
		}
	}
}

// fail(code) contains a variable in Error{Code: code}; collect literal uses of
// both construction forms so either spelling extends the checked vocabulary.
func collectVerifierCodes(t testing.TB, file *ast.File, codes map[string]bool) {
	t.Helper()
	ast.Inspect(file, func(n ast.Node) bool {
		var expression ast.Expr
		switch x := n.(type) {
		case *ast.CallExpr:
			name, ok := x.Fun.(*ast.Ident)
			if !ok || name.Name != "fail" {
				return true
			}
			if len(x.Args) != 1 {
				t.Fatal("unexpected fail arity")
			}
			literal, ok := x.Args[0].(*ast.BasicLit)
			if !ok || literal.Kind != token.STRING {
				t.Fatal("fail code is not a string literal")
			}
			expression = x.Args[0]
		case *ast.CompositeLit:
			name, ok := x.Type.(*ast.Ident)
			if !ok || name.Name != "Error" {
				return true
			}
			if len(x.Elts) == 1 {
				if _, keyed := x.Elts[0].(*ast.KeyValueExpr); !keyed {
					expression = x.Elts[0]
				}
			}
			for _, element := range x.Elts {
				if kv, ok := element.(*ast.KeyValueExpr); ok {
					if field, ok := kv.Key.(*ast.Ident); ok && field.Name == "Code" {
						expression = kv.Value
					}
				}
			}
		}
		if literal, ok := expression.(*ast.BasicLit); ok && literal.Kind == token.STRING {
			code, err := strconv.Unquote(literal.Value)
			if err != nil {
				t.Fatal(err)
			}
			codes[code] = true
		}
		return true
	})
}

func TestVerifierCodeCollectorIncludesDirectErrorLiterals(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "fixture.go", `package webauthn
 func sample(code string) { fail("call"); _ = Error{Code: "direct"}; _ = &Error{Code: "pointer"}; _ = Error{Code: code}; _ = Error{"positional"}; _ = &Error{"positional-pointer"}; _ = Error{code} }
 `, 0)
	if err != nil {
		t.Fatal(err)
	}
	codes := map[string]bool{}
	collectVerifierCodes(t, file, codes)
	if !reflect.DeepEqual(codes, map[string]bool{"call": true, "direct": true, "pointer": true, "positional": true, "positional-pointer": true}) {
		t.Fatal("code vocabulary omitted construction forms", codes)
	}
}

func TestDistinctDeviceKeysWithSameXCoordinate(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	positive, negative := key(8), key(8)
	negative.D.Sub(negative.Curve.Params().N, negative.D)
	negative.Y.Sub(negative.Curve.Params().P, negative.Y)
	for _, k := range []*ecdsa.PrivateKey{positive, negative} {
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		if err := f.r.AddDeviceKey(s.ID, ch, pub, sign(k, keyMessage("register", ch))); err != nil {
			t.Fatal("distinct key was refused", err)
		}
	}
	for _, k := range []*ecdsa.PrivateKey{positive, negative} {
		ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
		pub := elliptic.Marshal(k.Curve, k.X, k.Y)
		next, err := f.r.DeviceKeyStepUp(s.ID, ch, pub, sign(k, keyMessage("assert", ch)))
		if err != nil {
			t.Fatal("distinct key cannot step up", err)
		}
		s = next
	}
}

// Register only one point: accepting its unregistered negation would let a
// different private key authenticate merely because the X coordinates match.
func TestDeviceKeyStepUpRefusesUnregisteredNegatedPoint(t *testing.T) {
	f := setup(t)
	_, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	addKey(t, f, s.ID, 8)
	negative := key(8)
	negative.D.Sub(negative.Curve.Params().N, negative.D)
	negative.Y.Sub(negative.Curve.Params().P, negative.Y)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
	pub := elliptic.Marshal(negative.Curve, negative.X, negative.Y)
	proof := sign(negative, keyMessage("assert", ch))
	hash := sha256.Sum256(keyMessage("assert", ch))
	if !ecdsa.VerifyASN1(&negative.PublicKey, hash[:], proof) {
		t.Fatal("fixture must prove possession of the negated key")
	}
	next, err := f.r.DeviceKeyStepUp(s.ID, ch, pub, proof)
	if auditReason(err) != audit.DeviceKey || next.ID != "" {
		t.Fatalf("unregistered negated key accepted: next=%q err=%v", next.ID, err)
	}
	if !f.sessions.Allowed(s.ID) {
		t.Fatal("refused key rotated the original session")
	}
	// The registered point still succeeds with a fresh challenge.
	positive := key(8)
	ch = challenge(t, f.r, Binding{SessionID: s.ID}, DeviceKey)
	next, err = f.r.DeviceKeyStepUp(s.ID, ch, elliptic.Marshal(positive.Curve, positive.X, positive.Y), sign(positive, keyMessage("assert", ch)))
	if err != nil || next.ID == s.ID || next.ID == "" || f.sessions.Allowed(s.ID) || !f.r.StepUpFresh(next.ID, 5*time.Minute) {
		t.Fatalf("registered point did not rotate and step up: %v", err)
	}
}
