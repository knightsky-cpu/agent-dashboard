package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/shells"
)

// Audit fix gateway-4: serve hands its audit log to the agents registry too,
// so an agent's enrollment and removal reach audit.log.
func TestFixAssembledGatewayAuditsAgents(t *testing.T) {
	dir := privateDir(t)
	var out bytes.Buffer
	log, err := audit.New(&out, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := serveConfig{listen: "127.0.0.1:8796", host: "alpha.invalid", stateDir: dir, machine: "alpha"}
	gateway, commands, err := assemble(c, shells.Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(context.Context, []string, string) ([]byte, error) { return nil, nil }}, log, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = gateway.Close(ctx)
	}()
	post := func(path string, body map[string]string) map[string]string {
		t.Helper()
		data, _ := json.Marshal(body)
		r := httptest.NewRequest("POST", "https://alpha.invalid"+path, bytes.NewReader(data))
		r.Header.Set("Origin", "https://alpha.invalid")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		gateway.ServeHTTP(w, r)
		var reply map[string]string
		_ = json.Unmarshal(w.Body.Bytes(), &reply)
		if w.Code != 200 && w.Code != 204 {
			t.Fatal(path, w.Code, w.Body.String())
		}
		return reply
	}
	code, err := commands.AgentCode()
	if err != nil {
		t.Fatal(err)
	}
	k := agentKey(t)
	b64 := base64.RawURLEncoding
	ch, err := b64.DecodeString(post("/agent/enroll", map[string]string{"code": code, "machine": "beta", "publicKey": b64.EncodeToString(agentproto.MarshalPublic(&k.PublicKey))})["challenge"])
	if err != nil {
		t.Fatal(err)
	}
	m, _ := agentproto.Message(agentproto.Enroll, "https://alpha.invalid", "beta", ch, "")
	sig, _ := agentproto.Sign(k, m)
	out.Reset()
	post("/agent/enroll/finish", map[string]string{"challenge": b64.EncodeToString(ch), "signature": b64.EncodeToString(sig)})
	if !strings.Contains(out.String(), `"kind":"agent_enrolled"`) {
		t.Fatalf("enrollment not in audit.log: %q", out.String())
	}
	out.Reset()
	if err := commands.AgentRemove("beta"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"kind":"agent_removed"`) {
		t.Fatalf("removal not in audit.log: %q", out.String())
	}
}
