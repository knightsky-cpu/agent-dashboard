package term

import (
	"errors"
	"fmt"
	"syscall"
	"testing"
	"time"
)

// Every signal target comes from this iteration's successful scan. Quiet
// confirmation must continue even when an observed group disappears mid-kill.
// until bounds active cleanup, not the cost of 50 successful quiet scans:
// process-table enumeration can take most of that budget on a busy machine.
// A member seen after until is still killed, then fails confirmation; quiet
// scans cannot turn a recurring or persistent member into cleanup success.
func cleanupSessionGroups(sid int, scan func(int) ([]sessionProcess, error), signal func(int, syscall.Signal) error, observe func(string, ...any), until time.Time) (int, error) {
	var cleanupErr error
	quiet, refused := 0, 0
	for quiet < 50 {
		members, err := scan(sid)
		if err != nil {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("cleanup session scan: %w", err))
			break
		}
		if len(members) == 0 {
			quiet++
		} else {
			quiet = 0
		}
		groups := make(map[int]bool)
		for _, member := range members {
			if member.group > 1 {
				groups[member.group] = true
			}
		}
		for group := range groups {
			if err := signal(-group, syscall.SIGKILL); errors.Is(err, syscall.EPERM) {
				// A fresh scan and kill are not atomic: an exited group can be
				// recycled before the signal. Observe the refusal and rescan.
				refused++
				observe("cleanup group kill refused after fresh scan (EPERM)")
			} else if err != nil && !errors.Is(err, syscall.ESRCH) {
				cleanupErr = errors.Join(cleanupErr, fmt.Errorf("cleanup group kill: %w", err))
			}
		}
		if len(members) != 0 && !time.Now().Before(until) {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if quiet < 50 {
		cleanupErr = errors.Join(cleanupErr, errors.New("hopper cleanup did not confirm 50 empty scans"))
	}
	return refused, cleanupErr
}

func TestCleanupScannedGroupsSignalErrors(t *testing.T) {
	for _, tc := range []struct {
		name    string
		errno   error
		wantErr bool
		refused int
	}{
		{"recycled-group", syscall.EPERM, false, 1},
		{"gone-group", syscall.ESRCH, false, 0},
		{"invalid-signal", syscall.EINVAL, true, 0},
		{"success", nil, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			scans, signals, observations := 0, 0, 0
			scan := func(sid int) ([]sessionProcess, error) {
				if sid != 101 {
					t.Errorf("wrong session: %d", sid)
				}
				scans++
				switch scans {
				case 1:
					return []sessionProcess{{202, 202}, {203, 202}, {204, 0}, {205, 1}}, nil
				case 2:
					return []sessionProcess{{303, 303}}, nil
				default:
					return nil, nil
				}
			}
			signal := func(group int, sig syscall.Signal) error {
				signals++
				if sig != syscall.SIGKILL || (scans == 1 && group != -202) || (scans == 2 && group != -303) || scans > 2 {
					t.Errorf("signal outside current scan: scan=%d group=%d signal=%v", scans, group, sig)
				}
				if scans == 1 {
					return tc.errno
				}
				return nil
			}
			refused, err := cleanupSessionGroups(101, scan, signal, func(string, ...any) { observations++ }, time.Now().Add(2*time.Second))
			if (err != nil) != tc.wantErr || (tc.wantErr && !errors.Is(err, tc.errno)) {
				t.Errorf("cleanup error = %v; want error=%t (%v)", err, tc.wantErr, tc.errno)
			}
			if refused != tc.refused || observations != tc.refused {
				t.Errorf("refusals=%d observations=%d; want %d", refused, observations, tc.refused)
			}
			if scans != 52 || signals != 2 {
				t.Errorf("scans=%d signals=%d; want 52 fresh scans, 2 signals", scans, signals)
			}
		})
	}
}

func TestCleanupScannedGroupsRequiresQuiet(t *testing.T) {
	for _, mode := range []string{"scan-error", "never-quiet"} {
		t.Run(mode, func(t *testing.T) {
			scan := func(int) ([]sessionProcess, error) {
				if mode == "scan-error" {
					return nil, syscall.EINVAL
				}
				return []sessionProcess{{202, 202}}, nil
			}
			_, err := cleanupSessionGroups(101, scan, func(int, syscall.Signal) error { return syscall.EPERM }, t.Logf, time.Now().Add(20*time.Millisecond))
			if err == nil {
				t.Fatal("cleanup accepted an unconfirmed session")
			}
			if mode == "scan-error" && !errors.Is(err, syscall.EINVAL) {
				t.Fatalf("scan error hidden: %v", err)
			}
		})
	}
}

func TestCleanupScannedGroupsRestartsQuietConfirmation(t *testing.T) {
	scans, signals := 0, 0
	scan := func(int) ([]sessionProcess, error) {
		scans++
		if scans == 50 {
			return []sessionProcess{{202, 202}}, nil
		}
		return nil, nil
	}
	refused, err := cleanupSessionGroups(101, scan, func(int, syscall.Signal) error { signals++; return syscall.EPERM }, t.Logf, time.Now().Add(2*time.Second))
	if err != nil || scans != 100 || signals != 1 || refused != 1 {
		t.Fatalf("cleanup: scans=%d signals=%d refusals=%d err=%v", scans, signals, refused, err)
	}
}

// Quiet verification costs one real process-table scan per observation. Its
// progress must survive a busy machine even after the active kill budget ends.
func TestCleanupSlowQuietScansCompleteConfirmation(t *testing.T) {
	scans := 0
	scan := func(int) ([]sessionProcess, error) {
		scans++
		time.Sleep(2 * time.Millisecond)
		return nil, nil
	}
	_, err := cleanupSessionGroups(101, scan, func(int, syscall.Signal) error {
		t.Error("empty scan authorized a signal")
		return nil
	}, t.Logf, time.Now().Add(20*time.Millisecond))
	if err != nil || scans != 50 {
		t.Fatalf("slow quiet confirmation: scans=%d want=50 err=%v", scans, err)
	}
}

func TestCleanupLateMemberInvalidatesSlowQuietConfirmation(t *testing.T) {
	scans, signals := 0, 0
	scan := func(int) ([]sessionProcess, error) {
		scans++
		if scans == 50 {
			return []sessionProcess{{202, 202}}, nil
		}
		return nil, nil
	}
	_, err := cleanupSessionGroups(101, scan, func(group int, sig syscall.Signal) error {
		signals++
		if group != -202 || sig != syscall.SIGKILL {
			t.Error("wrong fresh target")
		}
		return nil
	}, t.Logf, time.Now().Add(-time.Second))
	if err == nil || scans != 50 || signals != 1 {
		t.Fatalf("late member accepted: scans=%d signals=%d err=%v", scans, signals, err)
	}
}
