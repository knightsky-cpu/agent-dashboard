package agentproto

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"strings"
	"testing"
)

func TestMessageFormat(t *testing.T) {
	ch := make([]byte, 32)
	for i := range ch {
		ch[i] = byte(i)
	}
	m, err := Message(Connect, "https://hub.invalid:8443", "alpha", ch, "")
	if err != nil || string(m) != "lab-term-agent-v1\nconnect\nhttps://hub.invalid:8443\nalpha\nAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" {
		t.Fatalf("%q %v", m, err)
	}
	s, err := Message(Stream, "https://hub.invalid:8443", "alpha", ch, "c3RyZWFtLWlkLTAwMDAwMQ")
	if err != nil || !strings.HasSuffix(string(s), "\nc3RyZWFtLWlkLTAwMDAwMQ") {
		t.Fatalf("%q %v", s, err)
	}
	for _, bad := range []struct {
		p               Purpose
		origin, machine string
		ch              []byte
		stream          string
	}{
		{"other", "https://hub.invalid", "alpha", ch, ""},
		{Connect, "", "alpha", ch, ""},
		{Connect, "https://hub.invalid\nx", "alpha", ch, ""},
		{Connect, "https://hub.invalid", "al pha", ch, ""},
		{Connect, "https://hub.invalid", "alpha", ch[:31], ""},
		{Connect, "https://hub.invalid", "alpha", ch, "c3RyZWFt"},
		{Stream, "https://hub.invalid", "alpha", ch, ""},
		{Stream, "https://hub.invalid", "alpha", ch, "has space"},
	} {
		if _, err := Message(bad.p, bad.origin, bad.machine, bad.ch, bad.stream); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
}

func TestMachineNames(t *testing.T) {
	for _, ok := range []string{"alpha", "Beta-2", strings.Repeat("a", 24)} {
		if !ValidMachine(ok) {
			t.Fatal(ok)
		}
	}
	for _, bad := range []string{"", "a b", "a/b", "a.b", strings.Repeat("a", 25), "ä"} {
		if ValidMachine(bad) {
			t.Fatal(bad)
		}
	}
}

func TestSignAndVerify(t *testing.T) {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	raw := elliptic.Marshal(elliptic.P256(), k.X, k.Y)
	pub, err := PublicKey(raw)
	if err != nil {
		t.Fatal(err)
	}
	msg := []byte("lab-term-agent-v1\nconnect\nx")
	sig, err := Sign(k, msg)
	if err != nil || !Verify(pub, msg, sig) || Verify(pub, append(msg, 'y'), sig) {
		t.Fatal("sign/verify")
	}
	if _, err := PublicKey(raw[:64]); err == nil {
		t.Fatal("short key accepted")
	}
	bad := append([]byte(nil), raw...)
	bad[64] ^= 1
	if _, err := PublicKey(bad); err == nil {
		t.Fatal("off-curve key accepted")
	}
}

func TestDecodeIsStrict(t *testing.T) {
	f, err := Decode([]byte(`{"type":"result","id":"7","shells":[{"name":"lab-term-1","attached":true}]}`))
	if err != nil || f.Type != "result" || len(f.Shells) != 1 || !f.Shells[0].Attached {
		t.Fatal(f, err)
	}
	for _, bad := range []string{`{}`, `{"type":"nope"}`, `{"type":"list","extra":1}`, `[1]`, `{"type":"list"} {}`, `{"type":"list","id":"` + strings.Repeat("a", MaxFrame) + `"}`} {
		if _, err := Decode([]byte(bad)); err == nil {
			t.Fatalf("accepted %.40q", bad)
		}
	}
}

// TH1-1: a stray closing bracket after the object is trailing data.
func TestTH1ADecodeRefusesTrailingData(t *testing.T) {
	for _, bad := range []string{`{"type":"list"}}`, `{"type":"list"}]`, `{"type":"list"} ]`, `{"type":"list"}x`} {
		if _, err := Decode([]byte(bad)); err == nil {
			t.Fatalf("accepted %.40q", bad)
		}
	}
}

// Coverage: whitespace after the object is still one frame.
func TestTH1ADecodeAllowsTrailingWhitespace(t *testing.T) {
	if f, err := Decode([]byte("{\"type\":\"list\"}\n  \t")); err != nil || f.Type != "list" {
		t.Fatal(f, err)
	}
}
