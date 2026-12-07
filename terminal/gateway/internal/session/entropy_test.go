package session

import (
	"crypto/rand"
	"encoding/base64"
	"testing"
)

func TestDefaultRandomIsCryptoRand(t *testing.T) {
	table, clock := newTable(t)
	config := table.config
	config.Random = nil
	config.Now = clock.Now
	actual, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if actual.config.Random != rand.Reader {
		t.Fatal("default entropy source must be crypto/rand.Reader")
	}
}

// Every byte supplied is nonzero and consecutive reads are distinct. Reading
// only raw[:8] or raw[:15] leaves an encoded zero suffix and must fail.
type nonzeroReader struct{ next byte }

func (r *nonzeroReader) Read(p []byte) (int, error) {
	for i := range p {
		r.next = r.next%255 + 1
		p[i] = r.next
	}
	return len(p), nil
}

func TestTokensEncodeAllRandomBytes(t *testing.T) {
	table, _ := newTable(t)
	defer table.Kill()
	table.config.Random = &nonzeroReader{}
	item, err := table.Create("device-1")
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := table.MintTicket(item.ID)
	if err != nil {
		t.Fatal(err)
	}
	code, err := table.NewBootstrap()
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []struct{ name, value string }{
		{"session", item.ID}, {"ticket", ticket}, {"bootstrap", code},
	} {
		t.Run(token.name, func(t *testing.T) {
			raw, err := base64.RawURLEncoding.DecodeString(token.value)
			if err != nil || len(raw) < 16 {
				t.Fatal("token must encode at least 128 random bits")
			}
			for _, value := range raw {
				if value == 0 {
					t.Fatal("token encoded bytes not supplied by random source")
				}
			}
		})
	}
}
