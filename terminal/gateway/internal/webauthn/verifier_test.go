package webauthn

import (
	"strings"
	"testing"
)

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
	for _, host := range []string{"123.invalid", "0x7f.invalid"} {
		if _, err := NewVerifier(Config{host, "https://" + host + ":1"}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestConfigDNSRule(t *testing.T) {
	maxName := strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 61)
	for _, host := range []string{"a.a", "a.z", "a.b", "alpha.example.test", "123.invalid", "0x.invalid", "alpha.0x.invalid", "alpha.0xgoal.test", "a-z09.invalid", "a.b0", "a.b-0", strings.Repeat("a", 63) + ".test", "a." + strings.Repeat("b", 63), maxName} {
		t.Run("accept/"+host, func(t *testing.T) {
			if _, err := NewVerifier(Config{host, "https://" + host}); err != nil {
				t.Fatal(err)
			}
		})
	}
	for _, host := range []string{
		"alpha", "0x", "0xgoal", "127.0x", "127.0x.1", "127.0x.0x.1", "0x7f.0x.0x.1", "127.0.0.0x", "0x.0x.0x.0x", "0x.1", "0177.0x",
		"0x0a.0.0.1", "0xc0.0xa8.0x01.0x01", "127.0.0.0x1", "127.0x1", "1.2.3.4.5",
		"alpha.123", "alpha.0x1", "alpha.0x", "alpha.0177", "a.b.123", "a.b.0x7f", "foo.0",
		"0x.127.0.1", "127.0x.0.1", "127.0.0x.1", "127.0.0.0x",
		"a.0test", "a.-test", "a.test-", "-a.test", "a-.test", "a.-b.test", "a.b-.test",
		strings.Repeat("a", 64) + ".test", "a." + strings.Repeat("b", 64), maxName + "d",
	} {
		t.Run("refuse/"+host, func(t *testing.T) {
			_, err := NewVerifier(Config{host, "https://" + host})
			requireCode(t, err, "config_rpid")
		})
	}
}

func TestConfigFinalLabelBoundary(t *testing.T) {
	// Each digit must be rejected, including the reachable boundary at '9'.
	for digit := '0'; digit <= '9'; digit++ {
		for _, host := range []string{"a." + string(digit), "a." + string(digit) + "x", "127.0.0." + string(digit)} {
			t.Run("refuse/"+host, func(t *testing.T) {
				_, err := NewVerifier(Config{host, "https://" + host})
				requireCode(t, err, "config_rpid")
			})
		}
	}
	for _, host := range []string{"a.a", "a.ax", "a.a9"} {
		t.Run("accept/"+host, func(t *testing.T) {
			if _, err := NewVerifier(Config{host, "https://" + host}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestConfigMiddleLabelLength(t *testing.T) {
	t.Run("accept63", func(t *testing.T) {
		host := "a." + strings.Repeat("b", 63) + ".test"
		if _, err := NewVerifier(Config{host, "https://" + host}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("refuse64", func(t *testing.T) {
		host := "a." + strings.Repeat("b", 64) + ".test"
		_, err := NewVerifier(Config{host, "https://" + host})
		requireCode(t, err, "config_rpid")
	})
}

func TestConfigASCIIAndIDNAForms(t *testing.T) {
	// ASCII xn-- labels follow the DNS grammar; Unicode is never normalised.
	for _, host := range []string{"xn--alpha.example", "a.xn--alpha.example", "a.xn--test"} {
		t.Run("accept/"+host, func(t *testing.T) {
			if _, err := NewVerifier(Config{host, "https://" + host}); err != nil {
				t.Fatal(err)
			}
		})
	}
	for _, host := range []string{"xn--.example", "a.xn--.example", "a.xn--", "é.example", "a.é.example", "a.éxample", "a.９x", "a." + string([]byte{0xff}) + ".test"} {
		t.Run("refuse/"+host, func(t *testing.T) {
			_, err := NewVerifier(Config{host, "https://" + host})
			requireCode(t, err, "config_rpid")
		})
	}
}
