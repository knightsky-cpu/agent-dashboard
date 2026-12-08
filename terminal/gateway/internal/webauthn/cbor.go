package webauthn

import (
	"bytes"
	"encoding/binary"
	"unicode/utf8"
)

type cborValue struct {
	major byte
	n     uint64
	data  []byte
	text  string
	items []cborValue
	pairs []cborPair
}
type cborPair struct{ key, value cborValue }
type cborDecoder struct {
	b   []byte
	pos int
}

// Depth counts edges from the root item (depth zero); map pairs count as
// entries for the 32-entry container limit. Only major types 0 through 5 exist.
func decodeCBOR(b []byte) (cborValue, error) {
	d := cborDecoder{b: b}
	v, err := d.item(0)
	if err != nil {
		return cborValue{}, err
	}
	if d.pos != len(b) {
		return cborValue{}, fail("cbor_trailing")
	}
	return v, nil
}
func (d *cborDecoder) take(n uint64) ([]byte, error) {
	if n > uint64(len(d.b)-d.pos) {
		return nil, fail("cbor_truncated")
	}
	b := d.b[d.pos : d.pos+int(n)]
	d.pos += int(n)
	return b, nil
}
func (d *cborDecoder) argument(ai byte) (uint64, error) {
	if ai < 24 {
		return uint64(ai), nil
	}
	var width int
	var min uint64
	switch ai {
	case 24:
		width = 1
		min = 24
	case 25:
		width = 2
		min = 256
	case 26:
		width = 4
		min = 65536
	case 27:
		width = 8
		min = 1 << 32
	default:
		return 0, fail("cbor_length")
	}
	b, err := d.take(uint64(width))
	if err != nil {
		return 0, err
	}
	var n uint64
	switch width {
	case 1:
		n = uint64(b[0])
	case 2:
		n = uint64(binary.BigEndian.Uint16(b))
	case 4:
		n = uint64(binary.BigEndian.Uint32(b))
	case 8:
		n = binary.BigEndian.Uint64(b)
	}
	if n < min {
		return 0, fail("cbor_noncanonical")
	}
	return n, nil
}
func (d *cborDecoder) item(depth int) (cborValue, error) {
	if depth > 4 {
		return cborValue{}, fail("cbor_depth")
	}
	head, err := d.take(1)
	if err != nil {
		return cborValue{}, err
	}
	v := cborValue{major: head[0] >> 5}
	if v.major > 5 {
		return v, fail("cbor_type")
	}
	v.n, err = d.argument(head[0] & 31)
	if err != nil {
		return v, err
	}
	switch v.major {
	case 0, 1:
	case 2, 3:
		v.data, err = d.take(v.n)
		if err != nil {
			return v, err
		}
		if v.major == 3 {
			if !utf8.Valid(v.data) {
				return v, fail("cbor_utf8")
			}
			v.text = string(v.data)
		}
	case 4, 5:
		if v.n > 32 {
			return v, fail("cbor_items")
		}
		var previous []byte
		for i := uint64(0); i < v.n; i++ {
			start := d.pos
			child, e := d.item(depth + 1)
			if e != nil {
				return v, e
			}
			if v.major == 4 {
				v.items = append(v.items, child)
				continue
			}
			key := d.b[start:d.pos]
			if i > 0 && (len(previous) > len(key) || len(previous) == len(key) && bytes.Compare(previous, key) >= 0) {
				return v, fail("cbor_key_order")
			}
			previous = key
			value, e := d.item(depth + 1)
			if e != nil {
				return v, e
			}
			v.pairs = append(v.pairs, cborPair{child, value})
		}
	}
	return v, nil
}
