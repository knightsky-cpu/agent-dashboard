package term

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// F10: a successful kernel probe may mean only unreaped Linux zombies.
// Positive zombie evidence is required: an empty/non-atomic scan cannot
// override the kernel's report of hidden live members.
func TestOwnGroupProbeZombieEvidence(t *testing.T) {
	for _, tc := range []struct {
		name                string
		stats               []string
		scanErr, errorProbe error
		gone                bool
	}{
		{"zombie", []string{"102 (job) Z 1 101 101 0"}, nil, nil, true},
		{"dead", []string{"102 (job) X 1 101 101 0"}, nil, nil, true},
		{"live", []string{"102 (job) S 1 101 101 0"}, nil, nil, false},
		{"mixed", []string{"102 (job) Z 1 101 101 0", "103 (job) R 1 101 101 0"}, nil, nil, false},
		{"invisible", nil, nil, nil, false},
		{"other-group", []string{"102 (job) Z 1 202 101 0"}, nil, nil, false},
		{"malformed", []string{"malformed"}, nil, nil, false},
		{"refused", nil, syscall.EPERM, nil, false},
		{"probe-refused", []string{"102 (job) Z 1 101 101 0"}, nil, syscall.EPERM, false},
		{"kernel-gone", nil, nil, syscall.ESRCH, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ownGroupProbeResult(101, tc.errorProbe, tc.stats, tc.scanErr)
			if errors.Is(err, syscall.ESRCH) != tc.gone {
				t.Fatalf("group probe result %v; gone=%t", err, tc.gone)
			}
			if tc.errorProbe != nil && !errors.Is(err, tc.errorProbe) {
				t.Fatalf("lost kernel error: %v", err)
			}
		})
	}
}

// Additional filesystem coverage: invented records only, never the real /proc.
func TestProcGroupStatsOwnedTree(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"101", "102", "not-a-pid"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	record := "101 (job) Z 1 101 101 0"
	if err := os.WriteFile(filepath.Join(root, "101", "stat"), []byte(record), 0600); err != nil {
		t.Fatal(err)
	}
	stats, err := procGroupStats(root)
	if err != nil || len(stats) != 1 || stats[0] != record {
		t.Fatalf("fixture records %v err=%v", stats, err)
	}
	// A vanished numeric entry is tolerated; an actual read error is not.
	if err := os.Mkdir(filepath.Join(root, "102", "stat"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := procGroupStats(root); err == nil {
		t.Fatal("read error accepted as empty table")
	}
	if _, err := procGroupStats(filepath.Join(root, "absent")); err == nil {
		t.Fatal("missing process table accepted")
	}
}
