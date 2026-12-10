package admin

import (
	"errors"
	"fmt"
	"testing"

	"agentdashboard/terminal/gateway/internal/device"
)

// Pass DS1: kill, reset and clear-kill whose change took effect but was not
// saved answer "error not_saved"; any other failure keeps its old reply.
func TestNotSavedReplies(t *testing.T) {
	wrapped := fmt.Errorf("while saving: %w", device.ErrNotSaved)
	for _, cmd := range []string{"kill", "clear-kill", "reset"} {
		for _, c := range []struct {
			err  error
			want string
		}{
			{nil, "ok"},
			{device.ErrNotSaved, "error not_saved"},
			{wrapped, "error not_saved"},
			{errors.New("device: not saved"), "error unavailable"},
			{errors.New("device: killed"), "error unavailable"},
		} {
			ran := 0
			do := func() error { ran++; return c.err }
			got := run(Commands{Kill: do, ClearKill: do, Reset: do}, cmd)
			if got != c.want || ran != 1 {
				t.Fatalf("%s with %v: %q (ran %d), want %q", cmd, c.err, got, ran, c.want)
			}
		}
		if got := run(Commands{}, cmd); got != "error unavailable" {
			t.Fatalf("%s with no command: %q", cmd, got)
		}
	}
}

// The client reads "error not_saved" as a failure, whole and only exactly.
func TestClientReadsNotSavedAsAFailure(t *testing.T) {
	if _, err := readReply([]byte("error not_saved\n")); err == nil || err.Error() != "error not_saved" {
		t.Fatalf("error not_saved read as %v", err)
	}
	if got, err := readReply([]byte("error not_saved offline\n")); err != nil || got != "error not_saved offline" {
		t.Fatalf("an agent line read as %q %v", got, err)
	}
}
