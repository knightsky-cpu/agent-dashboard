package pty

import "testing"

// A missing or unusable PTY must fail here, rather than being skipped.
func TestOpenPair(t *testing.T) {
	pair, err := Open()
	if err != nil {
		t.Fatalf("open PTY: %v", err)
	}
	defer pair.Close()
	if pair.Master == nil || pair.Slave == nil {
		t.Fatal("both ends of the PTY are required")
	}
	if pair.Master.Fd() == pair.Slave.Fd() {
		t.Fatal("master and slave must be distinct descriptors")
	}
}

func TestWindowSize(t *testing.T) {
	pair, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	defer pair.Close()
	for _, want := range [][2]uint16{{24, 80}, {57, 132}} {
		if err := pair.Resize(want[0], want[1]); err != nil {
			t.Fatal(err)
		}
		rows, cols, err := pair.Size()
		if err != nil || rows != want[0] || cols != want[1] {
			t.Fatalf("window = %d,%d,%v; want %v", rows, cols, err, want)
		}
	}
	for _, invalid := range [][2]uint16{{0, 80}, {24, 0}} {
		if err := pair.Resize(invalid[0], invalid[1]); err == nil {
			t.Fatal("accepted an empty window")
		}
	}
	pair.Master.Close()
	if err := pair.Resize(24, 80); err == nil {
		t.Fatal("resize on a closed PTY succeeded")
	}
	if _, _, err := pair.Size(); err == nil {
		t.Fatal("size on a closed PTY succeeded")
	}
}
