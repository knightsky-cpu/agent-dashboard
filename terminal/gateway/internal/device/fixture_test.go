package device

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"sync"
	"testing"
	"time"

	"agentdashboard/terminal/gateway/internal/audit"
	"agentdashboard/terminal/gateway/internal/session"
	"agentdashboard/terminal/gateway/internal/webauthn"
)

const origin = "https://alpha.invalid:8843"

type testClock struct {
	mu      sync.Mutex
	now     time.Time
	observe func()
}

func (c *testClock) Now() time.Time {
	if c.observe != nil {
		c.observe()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}
func (c *testClock) Advance(d time.Duration) { c.mu.Lock(); defer c.mu.Unlock(); c.now = c.now.Add(d) }

type inertTimer struct{}

func (inertTimer) Stop() bool { return true }

type seededReader struct {
	n       uint64
	fail    bool
	observe func()
}

func (r *seededReader) Read(p []byte) (int, error) {
	if r.observe != nil {
		r.observe()
	}
	if r.fail {
		return 0, io.ErrUnexpectedEOF
	}
	r.n++
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], r.n)
	h := sha256.Sum256(b[:])
	for i := range p {
		p[i] = h[i%32]
	}
	return len(p), nil
}

type fixture struct {
	r             *Registry
	sessions      *session.Table
	clock         *testClock
	sessionRandom *seededReader
}

func setup(t testing.TB) *fixture { return setupAudited(t, nil) }
func setupAudited(t testing.TB, log *audit.Log) *fixture {
	return setupWithTimers(t, log, func(time.Duration, func()) session.Timer { return inertTimer{} })
}
func setupWithTimers(t testing.TB, log *audit.Log, after func(time.Duration, func()) session.Timer) *fixture {
	t.Helper()
	c := &testClock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	random := &seededReader{n: 1000}
	s, e := session.New(session.Config{AbsoluteTTL: time.Hour, IdleTTL: time.Hour, TicketTTL: time.Second, BootstrapTTL: 10 * time.Minute, BootstrapAttempts: 3, Now: c.Now, AfterFunc: after, Random: random, Audit: log})
	if e != nil {
		t.Fatal(e)
	}
	r, e := New(Config{Sessions: s, WebAuthn: webauthn.Config{RPID: "alpha.invalid", Origin: origin}, Now: c.Now, Random: &seededReader{}})
	if e != nil {
		t.Fatal(e)
	}
	return &fixture{r, s, c, random}
}
func (f *fixture) grant(t testing.TB) string {
	t.Helper()
	code, e := f.sessions.NewBootstrap()
	if e != nil {
		t.Fatal(e)
	}
	g, e := f.r.BeginEnrollment(code)
	if e != nil {
		t.Fatal(e)
	}
	return g
}
func challenge(t testing.TB, r *Registry, b Binding, c Ceremony) []byte {
	t.Helper()
	ch, e := r.Challenge(b, c)
	if e != nil {
		t.Fatal(e)
	}
	return ch
}
func key(seed byte) *ecdsa.PrivateKey {
	h := sha256.Sum256([]byte{seed})
	d := new(big.Int).SetBytes(h[:])
	n := elliptic.P256().Params().N
	d.Mod(d, new(big.Int).Sub(n, big.NewInt(1)))
	d.Add(d, big.NewInt(1))
	x, y := elliptic.P256().ScalarBaseMult(d.Bytes())
	return &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, D: d}
}

// A fixed nonce is confined to synthetic fixtures; never use it for real keys.
func sign(k *ecdsa.PrivateKey, msg []byte) []byte {
	h := sha256.Sum256(msg)
	n := k.Curve.Params().N
	nonce := big.NewInt(37)
	x, _ := k.Curve.ScalarBaseMult(nonce.Bytes())
	r := new(big.Int).Mod(x, n)
	s := new(big.Int).Mul(r, k.D)
	s.Add(s, new(big.Int).SetBytes(h[:]))
	s.Mul(s, new(big.Int).ModInverse(nonce, n))
	s.Mod(s, n)
	out, _ := asn1.Marshal(struct{ R, S *big.Int }{r, s})
	return out
}
func cborHead(major byte, n int) []byte {
	if n < 24 {
		return []byte{major<<5 | byte(n)}
	}
	if n < 256 {
		return []byte{major<<5 | 24, byte(n)}
	}
	return []byte{major<<5 | 25, byte(n >> 8), byte(n)}
}
func cb(major byte, b []byte) []byte { return append(cborHead(major, len(b)), b...) }
func client(kind string, ch []byte) []byte {
	b, _ := json.Marshal(map[string]any{"type": kind, "origin": origin, "challenge": base64.RawURLEncoding.EncodeToString(ch)})
	return b
}
func auth(count uint32, flags byte) []byte {
	h := sha256.Sum256([]byte("alpha.invalid"))
	b := append(h[:], flags, 0, 0, 0, 0)
	binary.BigEndian.PutUint32(b[33:], count)
	return b
}
func registration(seed byte, ch []byte) ([]byte, []byte) {
	k := key(seed)
	id := bytes.Repeat([]byte{seed}, 16)
	cose := []byte{0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21}
	cose = append(cose, cb(2, k.X.FillBytes(make([]byte, 32)))...)
	cose = append(cose, 0x22)
	cose = append(cose, cb(2, k.Y.FillBytes(make([]byte, 32)))...)
	ad := append(auth(0, 0x45), make([]byte, 16)...)
	ad = append(ad, 0, 16)
	ad = append(ad, id...)
	ad = append(ad, cose...)
	ao := []byte{0xa3}
	ao = append(ao, cb(3, []byte("fmt"))...)
	ao = append(ao, cb(3, []byte("none"))...)
	ao = append(ao, cb(3, []byte("attStmt"))...)
	ao = append(ao, 0xa0)
	ao = append(ao, cb(3, []byte("authData"))...)
	ao = append(ao, cb(2, ad)...)
	return client("webauthn.create", ch), ao
}
func assertion(seed byte, ch []byte, count uint32) (id, cd, ad, sig []byte) {
	id = bytes.Repeat([]byte{seed}, 16)
	cd = client("webauthn.get", ch)
	ad = auth(count, 5)
	h := sha256.Sum256(cd)
	sig = sign(key(seed), append(bytes.Clone(ad), h[:]...))
	return
}
func enroll(t testing.TB, f *fixture, seed byte) (Device, session.Session) {
	t.Helper()
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	cd, ao := registration(seed, ch)
	d, s, e := f.r.FinishEnrollment(g, "lane-1", ch, cd, ao)
	if e != nil {
		t.Fatal(e)
	}
	return d, s
}
func step(t testing.TB, f *fixture, s session.Session, seed byte, count uint32) session.Session {
	t.Helper()
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	id, cd, ad, sig := assertion(seed, ch, count)
	next, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig)
	if e != nil {
		t.Fatal(e)
	}
	return next
}
