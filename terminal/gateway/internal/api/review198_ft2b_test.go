package api

import (
	"bytes"
	"context"
	"net/http"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/gate"
)

// Pass FT2b: review 198 F8, F9 (surviving mutants M15, M18) and F12.

// 198 F8 (M15): unlocking with another live device's passkey is "forbidden":
// the passkey is paired, only not to this session's device.
func TestFT2bPasskeyUnlockWithAnotherDevicesPasskeyIsForbidden(t *testing.T) {
	f := setup(t)
	f.enroll(t) // device one: passkey seed 1
	first := f.cookie
	f.cookie = nil
	f.seed = 2
	f.enroll(t) // device two: passkey seed 2
	f.cookie = first
	ch := decode(t, f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)["challenge"])
	id, cd, ad, sig := assertion(2, ch, 1)
	if !bytes.Equal(id, bytes.Repeat([]byte{2}, 16)) {
		t.Fatal("fixture credential")
	}
	wantCode(t, f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 403), "forbidden")
}

// 198 F9 (M18): a live session of a revoked device is not paired on the
// shell routes.
func TestFT2bShellRoutesForARevokedDevice(t *testing.T) {
	f := setup(t)
	id := f.enroll(t)
	f.request(t, "POST", "/api/devices/revoke", map[string]any{"target": id}, 204)
	item, err := f.table.Create(id) // a session that outlived the revoke
	if err != nil {
		t.Fatal(err)
	}
	f.cookie = &http.Cookie{Name: gate.CookieName, Value: item.ID}
	wantCode(t, f.request(t, "GET", "/api/shells", nil, 403), "not_paired")
	wantCode(t, f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 403), "not_paired")
}

// 198 F12: /agent/stream's heartbeat uses the hub's allowance, as
// /agent/connect's does.
func TestFT2bAgentStreamUsesTheHubsAllowance(t *testing.T) {
	f := setup(t)
	const every, within, allowance = 300 * time.Millisecond, 300 * time.Millisecond, 1500 * time.Millisecond
	f.api.setHeartbeat(every, within)
	f.api.setAllowance(allowance)
	server := listen(t, f)
	k := newAgentKey(t)
	f.enrollAgent(t, "beta", k)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a := newFakeAgent(t, server, "beta", k)
	fixQuietStreams(t, ctx, a)
	s, err := f.api.config.Agents.OpenStream(ctx, "beta", ft2cShell("lab-term-1", "$1"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	defer func() {
		for len(a.streams) > 0 {
			(<-a.streams).CloseNow()
		}
	}()
	go func() { _, _ = s.Read(make([]byte, 64)) }()
	go func() {
		for {
			if _, err := s.Write([]byte("x")); err != nil {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
	}()
	start := time.Now()
	select {
	case <-s.Done():
	case <-time.After(every + allowance + time.Second):
		t.Fatal("the stream outlived the hub's allowance")
	}
	if d := time.Since(start); d < allowance {
		t.Fatal("ended after", d, "before the allowance")
	}
}
