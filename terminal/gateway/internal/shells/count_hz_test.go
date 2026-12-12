package shells

import (
	"context"
	"reflect"
	"strings"
	"testing"
)

// HZ H5-169 F1 and F3: the attached count of a list-sessions line is a plain
// base-10 number that fits 32 bits. A hex count ("1f"), a "0x" count, a count
// with a tab in front, a count too big for 32 bits and a count with an
// octal-looking zero all either list correctly or drop the line; "10" is a
// decimal ten, so that shell is attached.
func TestHZListReadsTheCountAsDecimal(t *testing.T) {
	lines := []string{
		"10 $1 id-lab-term-1-0001 $1 lab-term-1",
		"1f $2 id-lab-term-2-0001 $2 lab-term-2",
		"0x1 $3 id-lab-term-3-0001 $3 lab-term-3",
		"\t1 $4 id-lab-term-4-0001 $4 lab-term-4",
		"1\t $5 id-lab-term-5-0001 $5 lab-term-5",
		"4294967296 $6 id-lab-term-6-0001 $6 lab-term-6",
		"4294967295 $7 id-lab-term-7-0001 $7 lab-term-7",
		"010 $8 id-lab-term-8-0001 $8 lab-term-8",
		"0b1 $9 id-lab-term-9-0001 $9 lab-term-9",
		"1_0 $10 id-lab-term-10-0001 $10 lab-term-10",
	}
	f := &h5tTmux{list: strings.Join(lines, "\n")}
	list, err := h5tManager(t, f).List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []Shell{
		{Name: "lab-term-1", ID: "id-lab-term-1-0001", Attached: true, Session: "$1", Server: fakePid},
		{Name: "lab-term-7", ID: "id-lab-term-7-0001", Attached: true, Session: "$7", Server: fakePid},
		{Name: "lab-term-8", ID: "id-lab-term-8-0001", Attached: true, Session: "$8", Server: fakePid},
	}
	if !reflect.DeepEqual(list, want) {
		t.Fatalf("list=%v", list)
	}
	for _, name := range []string{"lab-term-2", "lab-term-3", "lab-term-4", "lab-term-5", "lab-term-6", "lab-term-9", "lab-term-10"} {
		if h5tManager(t, f).Exists(context.Background(), name) {
			t.Fatal(name, "placed from a count that is not a plain decimal")
		}
	}
}
