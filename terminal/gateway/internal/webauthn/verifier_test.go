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

func TestConfigDNSAndPortTightening(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "127.1", "0177.0.0.1", "0x7f.0.0.1", "0x7f000001", "2130706433", "123.456", "999999999999999999999999999999", "::1", "[::ffff:127.0.0.1]"} {
		t.Run(host, func(t *testing.T) {
			_, err := NewVerifier(Config{host, "https://" + host})
			requireCode(t, err, "config_rpid")
		})
	}
	for _, port := range []string{"0", "00", "01", "0443", "08843"} {
		t.Run("port="+port, func(t *testing.T) {
			_, err := NewVerifier(Config{"alpha.invalid", "https://alpha.invalid:" + port})
			requireCode(t, err, "config_origin")
		})
	}
	for _, host := range []string{"123.invalid", "alpha.123", "0x7f.invalid"} {
		if _, err := NewVerifier(Config{host, "https://" + host + ":1"}); err != nil {
			t.Fatal(err)
		}
	}
}
