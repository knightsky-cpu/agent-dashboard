package shells

import (
	"context"
	"strings"
	"testing"
)

// HZ FT2-203-F1: CreateShell checks the answer of new-session -P -F and ends
// the session it just made when the answer is malformed.
func TestHZCreateShellMalformedAnswerKillsTheNewSession(t *testing.T) {
	for name, answer := range map[string]string{
		"empty":             "",
		"session only":      "$3",
		"name not an id":    "lab-term-1 4242",
		"session by name":   "=lab-term-1 4242",
		"server not a pid":  "$3 x",
		"server zero":       "$3 0",
		"server negative":   "$3 -7",
		"extra server text": "$3 42 42",
	} {
		t.Run(name, func(t *testing.T) {
			var calls [][]string
			m, err := New(Config{Tmux: "/fake/tmux", Home: "/fake-home", LoginShell: "/bin/sh", Run: func(_ context.Context, argv []string, _ string) ([]byte, error) {
				calls = append(calls, argv)
				switch argv[1] {
				case "list-sessions":
					return nil, nil
				case "new-session":
					return []byte(answer + "\n"), nil
				case "kill-session":
					return nil, nil
				}
				t.Errorf("unexpected tmux call %q", argv)
				return nil, nil
			}})
			if err != nil {
				t.Fatal(err)
			}
			s, err := m.CreateShell(context.Background(), "")
			if err == nil || err.Error() != "tmux new-session answer" || s != (Shell{}) {
				t.Fatalf("shell %+v err %v", s, err)
			}
			last := calls[len(calls)-1]
			if strings.Join(last[1:], " ") != "kill-session -t =lab-term-1" {
				t.Fatalf("the new session was not ended by name: %q", calls)
			}
			for _, c := range calls {
				if c[1] == "set-option" || c[1] == "show-options" {
					t.Fatalf("an id was stored on a session with a bad answer: %q", c)
				}
			}
		})
	}
}
