package webauthn

import "testing"

func TestConfig(t *testing.T) {
	for _, c := range []Config{{"alpha.invalid", "https://alpha.invalid"}, {"alpha.invalid", "https://alpha.invalid:8843"}, {"alpha.invalid", "https://alpha.invalid:443"}} {
		if _, err := NewVerifier(c); err != nil {
			t.Fatalf("valid config: %v", err)
		}
	}
	for _, c := range []Config{
		{"", "https://"}, {"Alpha.invalid", "https://Alpha.invalid"}, {"alpha.invalid.", "https://alpha.invalid."},
		{"-alpha.invalid", "https://-alpha.invalid"}, {"alpha-.invalid", "https://alpha-.invalid"}, {"alpha..invalid", "https://alpha..invalid"},
		{"alpha_invalid", "https://alpha_invalid"}, {"127.0.0.1", "https://127.0.0.1"}, {"[::1]", "https://[::1]"},
		{"alpha.invalid", "http://alpha.invalid"}, {"alpha.invalid", "https://beta.invalid"}, {"alpha.invalid", "https://alpha.invalid/"},
		{"alpha.invalid", "https://alpha.invalid?x"}, {"alpha.invalid", "https://alpha.invalid#x"}, {"alpha.invalid", "https://user@alpha.invalid"},
		{"alpha.invalid", "HTTPS://alpha.invalid"}, {"alpha.invalid", "https://alpha.invalid:"}, {"alpha.invalid", "https://alpha.invalid:0"},
		{"alpha.invalid", "https://alpha.invalid:65536"}, {"alpha.invalid", "https://alpha.invalid:+443"},
	} {
		if _, err := NewVerifier(c); err == nil {
			t.Errorf("accepted invalid config: %#v", c)
		}
	}
}
