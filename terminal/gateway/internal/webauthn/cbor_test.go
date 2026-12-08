package webauthn

import (
	"bytes"
	"fmt"
	"testing"
)

func TestCBORMapDepth(t *testing.T) {
	for _, keys := range []bool{false, true} {
		for _, depth := range []int{4, 5} {
			t.Run(fmt.Sprintf("keys=%v/depth=%d", keys, depth), func(t *testing.T) {
				b := []byte{0}
				for i := 0; i < depth; i++ {
					if keys {
						b = append(append([]byte{0xa1}, b...), 0)
					} else {
						b = append([]byte{0xa1, 0}, b...)
					}
				}
				_, err := decodeCBOR(b)
				if depth == 4 && err != nil {
					t.Fatal(err)
				} else if depth == 5 {
					requireCode(t, err, "cbor_depth")
				}
			})
		}
	}
}

func TestCBOR(t *testing.T) {
	valid := [][]byte{
		{0}, {23}, {24, 24}, {24, 255}, {25, 1, 0}, {25, 255, 255}, {26, 0, 1, 0, 0}, {26, 255, 255, 255, 255},
		{27, 0, 0, 0, 1, 0, 0, 0, 0}, {27, 255, 255, 255, 255, 255, 255, 255, 255}, {0x20}, {0x40}, {0x60}, {0x80}, {0xa0},
		{0xa2, 0, 0, 0x20, 0}, {0xa2, 0, 0, 0x60, 0}, {0xa2, 0x20, 0, 0x18, 0x18, 0}, {0x81, 0x81, 0x81, 0x81, 0},
		append([]byte{0x98, 32}, bytes.Repeat([]byte{0}, 32)...),
	}
	m := []byte{0xb8, 32}
	for i := 0; i < 32; i++ {
		m = append(m, encHead(0, uint64(i))...)
		m = append(m, 0)
	}
	valid = append(valid, m)
	for i, b := range valid {
		if _, err := decodeCBOR(b); err != nil {
			t.Errorf("valid %d: %v", i, err)
		}
	}
	invalid := [][]byte{
		{}, {0, 0}, {24, 23}, {25, 0, 255}, {26, 0, 0, 255, 255}, {27, 0, 0, 0, 0, 255, 255, 255, 255},
		{24}, {25, 1}, {26, 1, 2, 3}, {27, 1, 2, 3, 4, 5, 6, 7}, {28}, {29}, {30}, {31}, {0x5f}, {0x7f}, {0x9f}, {0xbf}, {0xff},
		{0xc0, 0}, {0xc0}, {0xf4}, {0xf5}, {0xf6}, {0xf7}, {0xf8, 32}, {0xf9, 0, 0}, {0xfa, 0, 0, 0, 0}, {0xfb, 0, 0, 0, 0, 0, 0, 0, 0},
		{0x61, 0xff}, {0x42, 1}, {0x62, 'a'}, {0x81}, {0xa1, 0},
		{0xa2, 0, 0, 0, 1}, {0xa2, 1, 0, 0, 0}, {0xa2, 0x60, 0, 0, 0}, {0xa2, 0x18, 0x18, 0, 0x20, 0},
		{0x81, 0x81, 0x81, 0x81, 0x81, 0},
		append([]byte{0x98, 33}, bytes.Repeat([]byte{0}, 33)...),
		{0x5b, 255, 255, 255, 255, 255, 255, 255, 255},
	}
	m = []byte{0xb8, 33}
	for i := 0; i < 33; i++ {
		m = append(m, encHead(0, uint64(i))...)
		m = append(m, 0)
	}
	invalid = append(invalid, m)
	for i, b := range invalid {
		if _, err := decodeCBOR(b); err == nil {
			t.Errorf("accepted invalid %d: %x", i, b)
		}
	}
}

// The synthetic encoder emits only canonical definite-length values.
func encHead(major byte, n uint64) []byte {
	switch {
	case n < 24:
		return []byte{major<<5 | byte(n)}
	case n < 256:
		return []byte{major<<5 | 24, byte(n)}
	case n < 65536:
		return []byte{major<<5 | 25, byte(n >> 8), byte(n)}
	case n < 1<<32:
		return []byte{major<<5 | 26, byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)}
	}
	return []byte{major<<5 | 27, byte(n >> 56), byte(n >> 48), byte(n >> 40), byte(n >> 32), byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)}
}
