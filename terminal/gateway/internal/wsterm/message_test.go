package wsterm

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Exercise the real Accept/read-limit code through an in-memory transport.
// Real listener integration remains a separate lead-run check.
type pipeUpgradeWriter struct {
	*httptest.ResponseRecorder
	conn net.Conn
}

func (w *pipeUpgradeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	// net/http flushes its pending response headers when hijacked. Preserve
	// that behavior; a recorder alone stores them without writing to the pipe.
	if _, err := fmt.Fprintf(w.conn, "HTTP/1.1 %d %s\r\n", w.Code, http.StatusText(w.Code)); err != nil {
		return nil, nil, err
	}
	if err := w.Header().Write(w.conn); err != nil {
		return nil, nil, err
	}
	if _, err := io.WriteString(w.conn, "\r\n"); err != nil {
		return nil, nil, err
	}
	return w.conn, bufio.NewReadWriter(bufio.NewReader(w.conn), bufio.NewWriter(w.conn)), nil
}

func TestBinaryMessageLimitWithoutListener(t *testing.T) {
	gate := &testGate{}
	gate.valid.Store(true)
	bridge, err := New("https://terminal.example", gate)
	if err != nil {
		t.Fatal(err)
	}
	terminal := newTerminal(t)
	server, peer := net.Pipe()
	done := make(chan struct{})
	t.Cleanup(func() {
		peer.Close()
		server.Close()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Error("pipe handler cleanup stuck")
		}
	})
	r := admissionRequest()
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "websocket")
	r.Header.Set("Sec-WebSocket-Version", "13")
	r.Header.Set("Sec-WebSocket-Key", "AAECAwQFBgcICQoLDA0ODw==")
	go func() {
		defer close(done)
		bridge.Handler("session-a", terminal).ServeHTTP(&pipeUpgradeWriter{ResponseRecorder: httptest.NewRecorder(), conn: server}, r)
	}()
	peer.SetDeadline(time.Now().Add(2 * time.Second))
	response, err := http.ReadResponse(bufio.NewReader(peer), r)
	if err != nil || response.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("pipe upgrade: %v %v", response, err)
	}
	var want []byte
	for _, size := range []int{32769, 65536} {
		payload := bytes.Repeat([]byte{0xa5}, size)
		frame := []byte{0x82} // Final binary frame, masked client payload.
		if size < 65536 {
			frame = binary.BigEndian.AppendUint16(append(frame, 0xfe), uint16(size))
		} else {
			frame = binary.BigEndian.AppendUint64(append(frame, 0xff), uint64(size))
		}
		mask := []byte{1, 2, 3, 4}
		frame = append(frame, mask...)
		for i, b := range payload {
			frame = append(frame, b^mask[i%4])
		}
		if _, err := peer.Write(frame); err != nil {
			t.Fatal(err)
		}
		awaitInput(t, terminal)
		want = append(want, payload...)
		if !bytes.Equal(terminal.inputBytes(), want) {
			t.Fatalf("valid %d-byte binary message was refused or changed", size)
		}
	}
}
