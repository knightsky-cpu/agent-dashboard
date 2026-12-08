package agent

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// ErrNoKey: the state folder holds no agent key yet (the machine is not enrolled).
var ErrNoKey = errors.New("no agent key: run labterm-agent enroll first")

const keyFile = "agent.key"

// PrepareStateDir creates the folder 0700, or accepts an existing one only if
// it is a real directory owned by this user and closed to everyone else.
func PrepareStateDir(dir string) error { return stateDir(dir, true) }

// stateDir checks the state folder; create makes a missing one (enroll only).
// Without create a missing folder is ErrNoKey: the machine is not enrolled,
// and run leaves the folder missing (review 147 F12).
func stateDir(dir string, create bool) error {
	if !filepath.IsAbs(dir) {
		return errors.New("state folder must be an absolute path")
	}
	// Clean first: lstat of "link/" or "link/." follows the link.
	dir = filepath.Clean(dir)
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		if !create {
			return ErrNoKey
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
		info, err = os.Lstat(dir)
	}
	if err != nil {
		return err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !ok || st.Uid != uint32(os.Getuid()) || info.Mode().Perm() != 0o700 {
		return errors.New("state folder must be a 0700 directory owned by this user")
	}
	return nil
}

// LoadKey reads the agent key: ErrNoKey when there is none (or no state
// folder), an error unless it is a non-empty regular 0600 file owned by this
// user holding a P-256 key. The file is opened without following a symlink
// and checked on the open handle. It never creates the folder.
func LoadKey(dir string) (*ecdsa.PrivateKey, error) {
	if err := stateDir(dir, false); err != nil {
		return nil, err
	}
	path := filepath.Join(filepath.Clean(dir), keyFile)
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNoKey
	}
	if err != nil {
		return nil, errors.New("agent key must be a 0600 file owned by this user")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !info.Mode().IsRegular() || !ok || st.Uid != uint32(os.Getuid()) || info.Mode().Perm() != 0o600 {
		return nil, errors.New("agent key must be a 0600 file owned by this user")
	}
	b, err := io.ReadAll(io.LimitReader(f, 4096))
	if err != nil {
		return nil, err
	}
	if len(b) == 0 {
		// An empty file is damage (a crash mid-write cannot produce one: writes are atomic).
		return nil, errors.New("agent key file is empty")
	}
	k, err := x509.ParseECPrivateKey(b)
	if err != nil || k.Curve != elliptic.P256() {
		return nil, errors.New("agent key file is damaged")
	}
	return k, nil
}

// LoadOrCreateKey returns the stored key, or makes and stores one when the
// folder has none. A refused key file is never replaced.
func LoadOrCreateKey(dir string) (*ecdsa.PrivateKey, error) {
	if err := PrepareStateDir(dir); err != nil {
		return nil, err
	}
	k, err := LoadKey(dir)
	if !errors.Is(err, ErrNoKey) {
		return k, err
	}
	k, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalECPrivateKey(k)
	if err != nil {
		return nil, err
	}
	if err := saveKey(filepath.Join(filepath.Clean(dir), keyFile), der); err != nil {
		return nil, err
	}
	return k, nil
}

// saveKey writes the key atomically: a 0600 temporary file in the same folder,
// synced, then renamed into place.
func saveKey(path string, b []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".agent-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	// rename replaces a path entry and never writes through a symlink.
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}
