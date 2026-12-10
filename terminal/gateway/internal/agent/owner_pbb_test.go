package agent

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// PBb item 4, F5 (review 231 mutant M26): owner.json must be a regular file
// with mode exactly 0600. A 0600 FIFO or directory, or a 0600 file with a
// setuid, setgid or sticky bit, is refused as such, and trusts nothing.
func TestPBbOwnerFileExactMode(t *testing.T) {
	const notAFile = "owner.json must be a 0600 file owned by this user"
	o1 := newKey(t)
	good, _ := json.Marshal(map[string]any{"version": 1, "keys": []agentproto.OwnerKey{ownerOf(o1)}})

	// special makes owner.json a good 0600 file, then adds bit; ok false
	// when this system does not keep that bit on a user's file.
	special := func(t *testing.T, path string, bit fs.FileMode) bool {
		t.Helper()
		if err := os.WriteFile(path, good, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, 0o600|bit); err != nil {
			return false
		}
		info, err := os.Lstat(path)
		return err == nil && info.Mode() == 0o600|bit
	}
	cases := map[string]func(t *testing.T, path string) bool{
		"setuid": func(t *testing.T, path string) bool { return special(t, path, os.ModeSetuid) },
		"setgid": func(t *testing.T, path string) bool { return special(t, path, os.ModeSetgid) },
		"sticky": func(t *testing.T, path string) bool { return special(t, path, os.ModeSticky) },
		"fifo": func(t *testing.T, path string) bool {
			if err := syscall.Mkfifo(path, 0o600); err != nil {
				return false
			}
			info, err := os.Lstat(path)
			return err == nil && info.Mode() == os.ModeNamedPipe|0o600
		},
		"directory": func(t *testing.T, path string) bool {
			if err := os.Mkdir(path, 0o700); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.Chmod(path, 0o700) })
			if err := os.Chmod(path, 0o600); err != nil {
				t.Fatal(err)
			}
			info, err := os.Lstat(path)
			return err == nil && info.Mode() == fs.ModeDir|0o600
		},
	}
	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			a, dir, _ := ownerAgent(t)
			path := filepath.Join(dir, "owner.json")
			if !build(t, path) {
				t.Skipf("this system keeps no 0600 %s here", name)
			}
			if _, _, err := loadOwners(dir); err == nil || err.Error() != notAFile {
				t.Fatalf("a 0600 %s owner.json: %v", name, err)
			}
			// It trusts nothing, and the hub's frame does not replace it.
			a.ownersBegin()
			a.ownersFrame(owners([]agentproto.OwnerKey{ownerOf(o1)}))
			if a.authorize(signedAt(t, o1, a), "attach", "lab-term-1") {
				t.Fatalf("a 0600 %s owner.json trusted a key", name)
			}
			if info, err := os.Lstat(path); err != nil || info.Mode().IsRegular() && info.Mode() == 0o600 {
				t.Fatalf("the %s owner.json was replaced: %v", name, err)
			}
		})
	}
}
