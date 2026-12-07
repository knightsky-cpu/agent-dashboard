//go:build darwin

package term

import (
	"encoding/binary"
	"testing"
)

const linuxPTYHoldsSlave = false

func TestDarwinProcessRecords(t *testing.T) {
	data := make([]byte, 2*darwinProcessSize)
	binary.LittleEndian.PutUint32(data[40:], 101)
	binary.LittleEndian.PutUint32(data[darwinProcessSize+40:], 102)
	data[darwinProcessSize+36] = 5 // zombie
	ids, err := darwinProcessIDs(data)
	if err != nil || len(ids) != 1 || ids[0] != 101 {
		t.Fatalf("process IDs: %v %v", ids, err)
	}
	if _, err := darwinProcessIDs(data[:len(data)-1]); err == nil {
		t.Fatal("truncated record accepted")
	}
}

func TestDarwinEmptyProcessTableIsAnError(t *testing.T) {
	for _, data := range [][]byte{nil, {}} {
		if _, err := darwinProcessIDs(data); err == nil {
			t.Fatal("empty process table masqueraded as an empty session")
		}
	}
}
