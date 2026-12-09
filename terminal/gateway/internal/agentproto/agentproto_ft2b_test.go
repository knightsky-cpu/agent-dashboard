package agentproto

import "testing"

// Pass FT2b: the ack frame (stream flow control) and an attach's tmux
// session id.
func TestFT2bFrames(t *testing.T) {
	f, err := Decode([]byte(`{"type":"ack","bytes":262144}`))
	if err != nil || f.Type != "ack" || f.Bytes != 262144 {
		t.Fatal(f, err)
	}
	f, err = Decode([]byte(`{"type":"attach","id":"1","name":"lab-term-1","stream":"c3RyZWFtLWlkLTAwMDAwMQ","session":"$3"}`))
	if err != nil || f.Session != "$3" {
		t.Fatal(f, err)
	}
	for _, bad := range []string{`{"type":"ack","bytes":-1}`, `{"type":"ack","bytes":1.5}`, `{"type":"ack","bytes":"1"}`, `{"type":"ack","bytes":18446744073709551616}`} {
		if _, err := Decode([]byte(bad)); err == nil {
			t.Fatal("decoded", bad)
		}
	}
	if got := string(Encode(Frame{Type: "ack", Bytes: 7})); got != `{"type":"ack","bytes":7}` {
		t.Fatal(got)
	}
}
