package term

import "testing"

func TestLinuxProcessRecords(t *testing.T) {
	for _, state := range []string{"S", "Z", "X"} {
		member, match, err := parseProcStat("102 (invented ) job) "+state+" 101 103 101 0", 101)
		if err != nil || member.pid != 102 || member.group != 103 || match != (state == "S") {
			t.Fatalf("stat: %v %v %v", member, match, err)
		}
	}
	for _, bad := range []string{"", "102 (job) S", "bad (job) S 101 103 101", "102 (job) S 101 bad 101", "102 (job) S 101 103 bad"} {
		if _, _, err := parseProcStat(bad, 101); err == nil {
			t.Fatalf("accepted malformed stat: %q", bad)
		}
	}
	_, match, err := parseProcStat("102 (job) S 101 103 999", 101)
	if err != nil || match {
		t.Fatal("wrong session matched")
	}
}
