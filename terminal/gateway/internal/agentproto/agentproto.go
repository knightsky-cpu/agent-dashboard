// Package agentproto is the terminal agents' wire protocol, Phase A (docs/briefs/t4-agents.md).
// Both the hub and the agent use it; neither builds a signed message any other way.
package agentproto

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strings"
)

const version = "lab-term-agent-v1"

// MaxFrame caps one JSON control frame.
const MaxFrame = 64 << 10

type Purpose string

const (
	Enroll  Purpose = "enroll"
	Connect Purpose = "connect"
	Stream  Purpose = "stream"
)

var (
	machineName = regexp.MustCompile(`^[A-Za-z0-9-]{1,24}$`)
	streamID    = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
)

// ValidMachine: 1 to 24 ASCII letters, digits or hyphens.
func ValidMachine(name string) bool { return machineName.MatchString(name) }

// ValidStream: an unpadded base64url stream id of 16 to 64 characters.
func ValidStream(id string) bool { return streamID.MatchString(id) }

// Message is the only way to build the text an agent signs:
// lab-term-agent-v1\n<purpose>\n<hub origin>\n<machine>\n<base64url challenge>[\n<stream id>].
// The challenge is 32 bytes; a stream id is present for Stream only.
func Message(p Purpose, origin, machine string, challenge []byte, stream string) ([]byte, error) {
	if p != Enroll && p != Connect && p != Stream {
		return nil, errors.New("agentproto: purpose")
	}
	if !strings.HasPrefix(origin, "https://") || len(origin) == len("https://") || strings.ContainsAny(origin[len("https://"):], " \t\r\n/") {
		return nil, errors.New("agentproto: origin")
	}
	if !ValidMachine(machine) {
		return nil, errors.New("agentproto: machine")
	}
	if len(challenge) != 32 {
		return nil, errors.New("agentproto: challenge")
	}
	m := version + "\n" + string(p) + "\n" + origin + "\n" + machine + "\n" + base64.RawURLEncoding.EncodeToString(challenge)
	if (p == Stream) != (stream != "") {
		return nil, errors.New("agentproto: stream")
	}
	if p == Stream {
		if !ValidStream(stream) {
			return nil, errors.New("agentproto: stream")
		}
		m += "\n" + stream
	}
	return []byte(m), nil
}

// PublicKey parses a 65-byte uncompressed P-256 point.
func PublicKey(raw []byte) (*ecdsa.PublicKey, error) {
	if len(raw) != 65 {
		return nil, errors.New("agentproto: key")
	}
	x, y := elliptic.Unmarshal(elliptic.P256(), raw)
	if x == nil {
		return nil, errors.New("agentproto: key")
	}
	return &ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, nil
}

// MarshalPublic is the 65-byte form of an agent's public key.
func MarshalPublic(k *ecdsa.PublicKey) []byte { return elliptic.Marshal(elliptic.P256(), k.X, k.Y) }

func Sign(k *ecdsa.PrivateKey, msg []byte) ([]byte, error) {
	h := sha256.Sum256(msg)
	return ecdsa.SignASN1(rand.Reader, k, h[:])
}

func Verify(pub *ecdsa.PublicKey, msg, sig []byte) bool {
	h := sha256.Sum256(msg)
	return ecdsa.VerifyASN1(pub, h[:], sig)
}

// Shell is one shell on an agent's machine. ID is the shell's id (FT2): 16
// to 64 characters from [A-Za-z0-9_-], made by the agent when the shell is
// made, never reused.
//
// Session is tmux's own session id ("$N") for the shell (FT2b): the hub
// binds a ticket to it and the attach names it.
type Shell struct {
	Name     string `json:"name"`
	ID       string `json:"id"`
	Attached bool   `json:"attached"`
	Session  string `json:"session,omitempty"`
	// Server is the tmux server's process id (FT2c): with Session and ID
	// it names one shell for good, across a tmux restart.
	Server string `json:"server,omitempty"`
}

// Frame is every JSON text frame on /agent/connect and /agent/stream. Binary
// frames on a stream are PTY bytes and never pass through here.
type Frame struct {
	Type      string  `json:"type"`
	ID        string  `json:"id,omitempty"`
	Challenge string  `json:"challenge,omitempty"`
	Machine   string  `json:"machine,omitempty"`
	Signature string  `json:"signature,omitempty"`
	Name      string  `json:"name,omitempty"`
	Stream    string  `json:"stream,omitempty"`
	Error     string  `json:"error,omitempty"`
	Shells    []Shell `json:"shells,omitempty"`
	ShellID   string  `json:"shellId,omitempty"` // a create result's new shell id (FT2)
	Session   string  `json:"session,omitempty"` // an attach's tmux session id (FT2b)
	Bytes     uint64  `json:"bytes,omitempty"`   // an ack's cumulative stream bytes (FT2b)
	Server    string  `json:"server,omitempty"`  // an attach's tmux server pid (FT2c)
	Rows      uint16  `json:"rows,omitempty"`
	Cols      uint16  `json:"cols,omitempty"`
	// PB (docs/briefs/pb-owner-pass.md): an attach's or end's pass, owner
	// proof and tab; an owners frame's keys; a hello's pinned-set status.
	Pass   string      `json:"pass,omitempty"`
	Proof  *OwnerProof `json:"proof,omitempty"`
	Tab    *Tab        `json:"tab,omitempty"`
	Owners *Owners     `json:"owners,omitempty"`
	Owner  string      `json:"owner,omitempty"`
}

var frameTypes = map[string]bool{"challenge": true, "hello": true, "ready": true, "stream": true,
	"list": true, "create": true, "end": true, "attach": true, "result": true, "resize": true, "ack": true,
	"owners": true} // PB: the hub's owner keys and endorsements

// Decode reads one frame strictly: one object, known fields and types only, size-capped.
func Decode(b []byte) (Frame, error) {
	var f Frame
	if len(b) > MaxFrame {
		return f, errors.New("agentproto: frame too large")
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(&f); err != nil || !frameTypes[f.Type] {
		return Frame{}, errors.New("agentproto: frame")
	}
	// More reports only on the current array or object, so it misses a stray
	// closing bracket. Anything but the end of input after the object is
	// trailing data.
	if _, err := d.Token(); err != io.EOF {
		return Frame{}, errors.New("agentproto: frame")
	}
	return f, nil
}

var b64 = base64.RawURLEncoding

func Encode(f Frame) []byte { b, _ := json.Marshal(f); return b }
