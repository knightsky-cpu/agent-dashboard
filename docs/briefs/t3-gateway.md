# Track 3 · the Go terminal gateway: lanes G and W (owner, 2026-12-06: "start two codex lanes to do the terminal gateway now")

For: the Codex builders of lanes G and W. `AGENTS.md` applies in full, including §5's Go rules and §7's single vendored-module exception. The owner's terminal decisions are `terminal/docs/decisions-t0.md` and `terminal/docs/decisions-t2.md` (D41 and D58 = Go; rules 1–14 apply to every line of gateway code). If this brief and AGENTS.md disagree, AGENTS.md wins: stop and report.

## What the gateway is

A small Go server, owned by the dashboard, that will later sit on the Delta behind its own `tailscale serve` HTTPS origin (D30) and give the owner shells on the lab machines in xterm (D40). It never shares the dashboard server's routes (D46). Nothing in these passes runs as a service, listens on a network or touches a machine: they build tested packages only. A later lead-run pass wires them into a binary, and the security code goes to review before it runs anywhere outside tests.

## Shared rules for both lanes

- **Module:** `terminal/gateway` (`module agentdashboard/terminal/gateway`, Go 1.27, `github.com/coder/websocket` v1.8.15 vendored). Do not change `go.mod`, `go.sum`, `tools.go` or anything under `vendor/`. Standard library plus that one package only.
- **Every Go command** runs from `terminal/gateway/` with `GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=vendor GOPROXY=off GOTELEMETRY=off` and `HOME`, `GOCACHE`, `GOPATH`, `GOMODCACHE`, `GOTMPDIR` all under `.tmp/<lane>/` (create them first). Verify with `go vet ./...` and `go test ./...` (add `-race` only if it works without cgo; otherwise say so), and build both targets: `GOOS=linux GOARCH=amd64 go build ./...` and `GOOS=darwin GOARCH=arm64 go build ./...`. Also run the repository's Python and Node suites (`docs/briefs/p4-lane-p.md` verification) to show nothing else broke.
- **Tests** use only temp directories under `.tmp/<lane>/` (via `t.TempDir()` with `TMPDIR` set there), never the network beyond `httptest` loopback, never a real key, and every subprocess has a context timeout.
- **Privacy:** nothing names a real machine, user, path, tailnet or the owner's other projects. Fixtures are invented.
- **Reference (read-only, never copy):** the experiments that decided these rules sit in your worktree at `.tmp/<lane>/reference/` (the lead copies them in). They show patterns that worked; production code is written fresh with tests first.
- **TDD** as AGENTS.md §3: RED first for every behaviour, then GREEN, then refactor.
- **The seam between the lanes:** lane W's WebSocket code depends only on this interface, which lane G's session table will satisfy in a later wiring pass. Lane W defines it in its own package; lane G does not import lane W.

```go
// Gate is asked before acting on every WebSocket frame (rule 1).
type Gate interface {
	// Allowed reports whether the session may still send or receive on this socket.
	Allowed(sessionID string) bool
}
```

Lane G exposes, from its session package, a method with the same signature (`Allowed(sessionID string) bool`) and a way to register a callback that fires when a session is revoked, rotated or expired (`OnEnd(func(sessionID string))`), so a later pass can close that session's sockets at once.

## Lane G · pass T2b: the HTTP gate and sessions

Branch `t3/t2b-gate`, worktree `.worktrees/lane-g`, base `main` at the commit the lead names. Files (new only): `terminal/gateway/internal/gate/…`, `terminal/gateway/internal/session/…`, `terminal/gateway/internal/audit/…` and their `_test.go` files.

1. **Gate (`internal/gate`)**: an `http.Handler` wrapper that rejects, before any handler runs: a `Host` not in an exact allow-list (host and port); state-changing requests (anything but GET and HEAD) whose `Origin` is not exactly the configured origin (scheme, host and port), or that lack it; `Sec-Fetch-Site` other than `same-origin` or `none` when present; methods outside an allow-list per route; request bodies that are not `application/json` with a JSON object at the top level (rule 4), and bodies over a size cap (413). A cookie parser that rejects a request with duplicate cookie names (rule 4) and only reads `__Host-` cookies set with `Secure`, `Path=/` and no `Domain`. Security headers on every response: `Content-Security-Policy` with `frame-ancestors 'none'` (D30), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on anything carrying a session.
2. **Sessions (`internal/session`)**: an in-memory table of server-minted, random, unguessable session IDs (from `crypto/rand`, at least 128 bits, never taken from a client); per session the device it belongs to, created, last-used, step-up time; absolute expiry and an idle timeout (rule 3); rotation that issues a new ID and kills the old one (on step-up and pairing, D30); revoke one session, revoke all of a device's sessions, and a **kill switch** that ends every session and refuses new ones until cleared; `Allowed(id)` and `OnEnd(cb)` as above; safe for concurrent use. A **single-use ticket** per WebSocket: minted for a valid session, bound to it, short-lived (seconds), consumed on first use, and dead if the session ends first. A **bootstrap code** for the first enrolment (D34): generated locally, shown once, single-use, short-lived, compared in constant time, with a small attempt limit that locks it out. Use injected clocks and random sources in tests.
3. **Audit (`internal/audit`)**: a metadata-only event log writer (rule 5): time, event kind (session created, rotated, ended, ticket minted or used, gate rejection with its reason, kill switch), session and device IDs shortened to a non-reversible tag, the route without its query string. It must be impossible to log a cookie, ticket, code, key or request body through its API; test that secrets passed by mistake are not written.
4. **Tests (RED first)** for every rule above, including: each gate rejection; a duplicate cookie; a 413; a non-object JSON body; expiry and idle timeout with a fake clock; rotation kills the old ID; revoke and kill switch end sessions, fire `OnEnd`, and make `Allowed` false at once (rule 1, E26); a ticket used twice, used after its session ended, or used after expiry; the bootstrap code's single use, expiry, constant-time compare and lock-out; concurrent use under `go test -race` if available; audit never writes a secret.

**Next pass for lane G (proposal only, not started):** T2d, WebAuthn (passkey) verification with the strict rules from E25, pairing codes that die with their issuer (rule 2), the revocation view and device keys (D59). It needs its own brief.

### Pass T2b-b · fixes from the T2b review (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b as committed (the lead names the hash). Same files as T2b. Every item is a fix with the six questions and a regression test that fails on T2b.
1. **The header tests must be able to fail (blocking; agy F1, cross-check).** The tests meant to prove a handler cannot drop the security headers read the recorder's live header map, which the gate's deferred rewrite repairs after the response was sent. Assert on what was actually written (`ResponseRecorder.Result().Header` captured at `WriteHeader`, or a writer that snapshots headers at the first write), and prove each test fails when the protection is removed.
2. **Output never keeps a session alive (minor; agy F3, cross-check SEC-2).** `Allowed(id)` must not refresh the idle timer. Add `Touch(id string) bool` that refreshes the idle deadline and reports whether the session is still allowed; the gateway will call it only on client input. Keep `Allowed` and `OnEnd` as the seam's read-only check. Document that lane W's bridge will call `Touch` on client input frames in the wiring pass (do not edit lane W).
3. **Outstanding tickets per session are capped (minor; agy F4).** A small fixed cap (for example 4) on unconsumed tickets per session; minting past it fails closed (or retires the oldest; choose and document); unused tickets are removed when they expire (prove the map shrinks).
4. **Untested guards get tests that fail without them (agy F2, cross-check):** the constant-time compare of the bootstrap code (a test that would fail if it were replaced by `==`, for example by asserting the code path uses `subtle.ConstantTimeCompare` through a seam, or by a dedicated helper with its own test), `cookie.Valid()` rejection of invalid bytes, rejection of an empty cookie part, and the ticket TTL cleanup.
Note for the wiring pass (not this pass): the gate replaces any page CSP with `frame-ancestors 'none'` only; the terminal page will need its full policy merged or added (cross-check SEC-1).

## Lane W · pass T2c: PTY, terminal process and WebSocket

Branch `t3/t2c-pty`, worktree `.worktrees/lane-w`, base `main` at the commit the lead names. Files (new only): `terminal/gateway/internal/pty/…` (with `pty_linux.go` and `pty_darwin.go`), `terminal/gateway/internal/term/…`, `terminal/gateway/internal/wsterm/…` and their `_test.go` files.

1. **PTY (`internal/pty`)**: open a pseudo-terminal pair with the standard library only (no cgo, no `creack/pty`): on Linux `/dev/ptmx` with `TIOCSPTLCK` and `TIOCGPTN`; on macOS `/dev/ptmx` with the grant, unlock and name ioctls. Set and read the window size. The reference shows working versions of both.
2. **Terminal process (`internal/term`)**: start a command (a shell or `tmux` later; tests use `/bin/sh`) on the PTY slave as a new session with the PTY as its controlling terminal; environment with `TERM=xterm-256color` and `COLORTERM=truecolor` (rule 8); **reap the child independently of the reader** (rule 13); on close, signal the whole session or foreground process group, keep reading the PTY until EOF (drain, rules 6 and 14), and close the master within a time limit; no zombie and no orphan; read coalescing **on macOS only** (rule 7), none on Linux (rule 12); resize. Default signal handling.
3. **WebSocket bridge (`internal/wsterm`)**: an `http.Handler` built on `github.com/coder/websocket` that takes an already-authorised session ID and a terminal (an interface, so tests can fake it) and pumps bytes both ways: **binary frames**; a `Gate.Allowed` check **before acting on every frame in both directions**, closing at once with a policy-violation code when it turns false (rule 1, E26); a 64 KiB maximum message size; flow control so a slow client applies back-pressure to the PTY reader rather than buffering without bound; output batching with a small time window; a small JSON control message for resize, kept separate from data; clean close codes (1000 normal, 1001 going away on shutdown, 1008 policy); the socket's `Origin` checked against the configured origin (the library's `OriginPatterns`, exact origin only). UTF-8 split across frames must survive in both directions (it is bytes, never re-decoded).
4. **Tests (RED first):** PTY open and window size on the platform the tests run on (the other platform must at least build); byte-exact echo through the PTY with `stty -opost` (rule 10); a large output flood arrives complete and bounded in memory; UTF-8 split across reads arrives intact; close drains to EOF, reaps the child and leaves no zombie (check the process is gone); a gate that flips to false mid-stream closes the socket with 1008 before the next frame is acted on; an oversized message is refused; a cross-origin socket is refused; a slow reader applies back-pressure. If the sandbox refuses to open a PTY or start a process, that is a stop to report (the lead runs those tests outside the sandbox); do not work around it.

### Pass T2c-b · Linux fix and sandbox note (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c as committed (the lead names the hash). Same files as T2c.
1. **Linux failure (blocking).** On the Delta (Linux, Go 1.27.4, `/bin/sh` is dash) `TestCloseDrainsBeforeMasterClose` fails three times out of three at `process.Wait(ctx)` with `exit status 1`; the drain itself worked (the marker was written before that line). macOS passes. Decide, with the six questions, whether `Wait` should report a child's non-zero exit as an error after the gateway itself closed the terminal (a shell ending on hang-up is a normal end), and define and test `Wait`'s contract either way; then make the test portable across dash, bash and macOS `sh` without weakening what it proves (the drain happens before the master closes, the child is reaped, no zombie). Add a test that runs the same close path with an explicit `/bin/sh` that exits non-zero.
2. **Loopback in the sandbox.** Your sandbox refuses `httptest` listeners. That is expected: the lead runs `internal/wsterm` tests outside the sandbox and on the Delta. Run everything else yourself and report the WebSocket package as "lead-run" rather than stopping.

**Next pass for lane W (proposal only, not started):** the tmux lifecycle (D35, D51: `lab-term-*` names, list, end, idle limit, cap per machine, D53 take-over), which needs its own brief.

## After both passes (lead)

Each pass gets a high-effort security review (agy on Claude, `-high`) plus the lead's three-lens cross-check, and the lead reruns the Go suite on the Delta (Linux) before merging. Then a short wiring pass puts the two together in `cmd/gateway` behind the gate, still running only on loopback in tests, and the owner reviews the security code before it runs anywhere else.

Report to `.tmp/<lane>/report-<pass>.md` with the AGENTS.md §6 template, repeated as your final message.
