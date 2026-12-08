package webauthn

import (
	"fmt"
	"regexp"
	"strings"
	"testing"
)

func TestConfigRPIDDifferential(t *testing.T) {
	// Independent grammar oracle: no verifier helpers or character-loop logic.
	// This catches widened character classes, skipped labels and changed bounds.
	rule := regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	check := func(name, host string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			want := len(host) <= 253 && rule.MatchString(host)
			_, err := NewVerifier(Config{RPID: host, Origin: "https://" + host})
			if got := err == nil; got != want {
				t.Fatalf("RPID %q: accepted=%v, oracle=%v, error=%v", host, got, want, err)
			}
		})
	}

	for labelPos, labelName := range []string{"first", "middle", "final"} {
		for charPos, charName := range []string{"first", "inner", "last"} {
			for value := 0; value <= 255; value++ {
				labels := []string{"abc", "def", "ghi"}
				label := []byte(labels[labelPos])
				label[charPos] = byte(value)
				labels[labelPos] = string(label)
				check(fmt.Sprintf("byte/%s/%s/%02x", labelName, charName, value), strings.Join(labels, "."))
			}
		}
	}

	for i, host := range []string{
		"", "a", "ab", "a.b", "a.z", "0.a", "a.b.c", "a.b.c.d",
		".a.b", "a.b.", "a..b", "a..b.c", "a.b..c", ".", "..",
		" a.b", "a.b ", "\ta.b", "a.b\n", "A.b", "a.B", "a_b.c", "a.b_c",
		"_.b", "a._", "a_b.c.d", "a.b_c.d", "a.b.c_d",
	} {
		check(fmt.Sprintf("whole/%02d", i), host)
	}

	// Four individually valid labels isolate the total-name limit from the
	// per-label limit; testing two oversizes also catches equality-only guards.
	for _, size := range []int{252, 253, 254, 255} {
		host := strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", size-192)
		check(fmt.Sprintf("name-length/%d", size), host)
	}
	for labelPos, labelName := range []string{"first", "middle", "final"} {
		for _, size := range []int{0, 1, 2, 62, 63, 64, 65} {
			labels := []string{"abc", "def", "ghi"}
			labels[labelPos] = strings.Repeat("a", size)
			check(fmt.Sprintf("label-length/%s/%d", labelName, size), strings.Join(labels, "."))
		}
	}
}
