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

### Pass T2b-c · security controls that survive mutation (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b-b as committed (the lead names the hash). Same files as T2b. The T2b-b review passed; the lead's cross-check then removed each security control in turn and found the suite still green for these. This pass is **tests first and tests only**: change production code only where a new test shows a real defect, and then answer the six questions for it. For each item, show in the report the mutant you applied in a scratch copy (under `.tmp/lane-g/`, never in the tracked files) and the test that fails on it, then that the test passes on the real code.
1. **The body read is bounded (blocking; G-MUT-1).** A test that fails if `io.LimitReader(r.Body, MaxBodyBytes+1)` becomes `io.ReadAll(r.Body)` or the limit is raised: for example a body reader that counts the bytes pulled and fails past the cap plus a small margin, with a chunked body far over the cap.
2. **A live ticket of an expired session is refused even before the expiry timer fires (blocking; G-MUT-2).** A test with a clock whose timers are delayed (the session passes its absolute or idle deadline, the timer has not run yet) that fails if `UseTicket` drops its `item == nil` guard.
3. **Origin is required on every state-changing method (blocking; G-MUT-3).** A route that allows DELETE, PUT and PATCH, and for each method a request with no Origin and one with a wrong Origin: 403 and the handler not called. It must fail if the check is narrowed to POST.
4. **Content-Type is exact (blocking; G-MUT-4).** Reject `text/plain; x=json`, `application/jsonx`, `application/json-seq`, a value that only contains `json`, and an unparsable media type, each with the handler not called; `application/json; charset=utf-8` stays accepted. It must fail for each of the three loosened checks the cross-check tried (substring, prefix, ignoring the parse error).
5. **Minor, same pass:** a 1xx other than 101 does not commit the writer (G-MUT-5: a handler that sends 103, then removes the headers, then writes, still gets every security header on the final response; use a writer or loopback server that records each status separately, since `httptest.ResponseRecorder` cannot); `SetSessionCookie` asserts `Max-Age` on issue and `Max-Age=0` on delete (G-MUT-6).
6. **Idle time follows client input only (lead resolution of RACE-1 and G-MUT-11, following T2b-b item 2).** `MintTicket` and `UseTicket` must not refresh the idle deadline: only `Touch` does, so a page that reconnects by itself without user input cannot keep a session alive. Test both. (This is a fix: six questions, RED on T2b-b.)
7. **Nits, if they stay small:** the review's N1 (assert the ticket map is empty right after a session ends), N2 (the bootstrap TTL timer cleanup), N3 (trim cookie parts with `strings.Trim(part, " \t")`, with a test using U+00A0), N4 (no callback copy when nothing ended); the cross-check's G-MUT-7 (case-exact Origin, Sec-Fetch-Site, cookie name and method), G-MUT-8 (a body read error is rejected), G-MUT-9 (the bootstrap check has no other comparison before the constant-time one), G-MUT-10 (an armed timer is stopped when re-armed) and G-MUT-12 (each configuration-validation branch). Skip any that would need a production change beyond N3 and N4, and say which.

### Pass T2b-g · races against the kill switch, revocation and single use are tested; exact Host (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b-f as committed (the lead names the hash). Tests only, unless a test shows a real defect. Echo review 32 passed T2b-f. The lead's cross-check (`.tmp/lane-g/evidence-t2b-f/crosscheck-t2b-f.json`, with `agy-32.md`) found the production code correct, but it found named security controls that a lock-placement mutant can defeat while the mandated plain `go test` stays green. On Linux, `-race` cannot run under `CGO_ENABLED=0`, so these tests must not depend on `-race`. Use the existing `config.Now` pause seam, or a test-only hook, so each interleaving is deterministic. Show each mutant failing in a scratch copy under `.tmp/lane-g/`.
1. **The kill switch wins every race (blocking; XC26-2).** Run Kill while a Create, NewBootstrap or Rotate is in flight, paused inside the operation. Afterwards no session made by that call is allowed. A bootstrap code made by that call is refused, including after ClearKill. Must fail on:
   - the killed check moved before Lock in Create, and in NewBootstrap;
   - an Unlock/Lock window after Create's killed check;
   - the same window in Rotate, between validLocked and endLocked.
2. **A bootstrap code and a ticket are each used once when two uses overlap (blocking; XC26-1, XC26-4).** Two overlapping UseBootstrap calls with the same code, and two overlapping UseTicket calls with the same ticket: exactly one succeeds each time. Must fail on:
   - UseBootstrap's lock removed;
   - UseBootstrap's lock released early;
   - an Unlock/Lock window between the compare and `remaining--`;
   - an Unlock/Lock window between the ticket lookup and `dropTicketLocked`;
   - `t.tickets[value]` read before Lock.
   Add UseBootstrap and Create to the deterministic caller list of `TestPerFrameCallsSerialiseWithSessionEnd`.
3. **RevokeDevice ends every session of the device (blocking; XC26-3).** A device with three live sessions, one of them rotated during the revoke: all are refused afterwards, each OnEnd callback fires exactly once, and the other device is untouched. Must fail on:
   - a `break` after the first endLocked;
   - scanning the map before Lock;
   - an Unlock/Lock window after each endLocked.
4. **Exact Host (blocking; XC26-6).** Host cases `alpha.invalid` (no port), `alpha.invalid:884`, `alpha.invalid:88430`, and a prefix or suffix of the allowed name: each gets 403, and the handler is not called.
5. **Every Table method locks before it touches table state (minor; review 32 F1, F2, XC26-5, nits XC26-3, XC26-4).** Extend the AST structure test:
   - parse every non-test `.go` file of the package, not only `session.go`;
   - walk the whole body, including nested blocks and closures;
   - require that no `t.` field other than `t.mu` is read or written before `t.mu.Lock()`, and that there is no `Unlock` before the end except the deferred one;
   - cover every `*Table` method and the timer callbacks.
   Also give OnEnd a behavioural test: an OnEnd that overlaps a session end loses no callback.
6. **Nits.**
   - The default `config.Random` is `crypto/rand.Reader` (XC26-7).
   - TestRealTimerCallbacksExpireWithoutTraffic uses a one-minute TTL (review 32 F4).
   - The stored-digest structure test rejects a later reassignment of the local alias (review 32 F3).

Report to `.tmp/lane-g/report-t2b-g.md`.

### Pass T2b-h · the last lock and Host gaps, pinned by behaviour first (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b-g as committed (the lead names the hash). Tests only, unless a test shows a real defect. Evidence: `.tmp/lane-g/evidence-t2b-g/`, holding `agy-38.md` (Echo review 38, FAIL) and `crosscheck-t2b-g.json`. Both found the production code correct. Each item must fail on its mutants under plain `go test`, in a scratch copy under `.tmp/lane-g/`.
1. **Exact Host, completely (blocking; review 38 F1, XC30-2, F6).** Cover:
   - a superstring or subdomain ending in the allowed name (`evil.alpha.invalid:8843`, `xalpha.invalid:8843`);
   - an empty Host header, setting `request.Host = ""` explicitly;
   - Host with surrounding whitespace;
   - an allow-list entry with no port (`alpha.invalid`, the form a deployment on 443 uses) receiving `alpha.invalid:1` and `alpha.invalid:8843`.
   Each gets 403, and the handler is not called. Must fail on: `HasSuffix`, a subdomain match, `r.Host != "" &&`, `TrimSpace`, and stripping the port from Host.
2. **RevokeDevice ends stepped-up sessions (blocking; XC30-1).** A device with a session rotated by `StepUpRotation` (and one rotated for both reasons): RevokeDevice refuses it. Must fail on `&& item.StepUp.IsZero()`.
3. **Behaviour before structure (blocking; review 38 F4, XC30-4).** Use the existing seams, adding test-only seams only where needed, so the lock windows are forced behaviourally and are not pinned by the AST test alone:
   - pause Kill while it holds the lock, and run Create and NewBootstrap against it;
   - pause inside Random between `validLocked` and `endLocked` in Rotate;
   - pause UseTicket before its delete, for example at `grant.timer.Stop()`.
   With `TestControlMethodsKeepUnlockDeferred` skipped, the brief's T2b-g lock mutants must still fail: the killed check before Lock in Create and NewBootstrap; the Unlock/Lock windows in Create, Rotate, UseBootstrap, UseTicket and RevokeDevice; and `t.tickets` read before Lock. Report which ones still need the AST test.
4. **The AST test closes the spelled-differently bypasses (blocking; review 38 F2, F3, XC30-S1, XC30-S2).** In every `*Table` method and every package-level function that takes a `*Table`, reject:
   - any reference to `t.mu` other than a direct `t.mu.Lock()` or `t.mu.Unlock()` (so no `&t.mu`, no `mu := &t.mu`);
   - any use of the receiver other than a direct field or method selector (so no `s := t`, no `(*t)`, and no passing `t` to a package-level helper that touches the lock or state), except to the existing locked helpers listed by name;
   - goto and labels;
   - a function literal that is called immediately or synchronously and takes or releases the lock.
   Only callback literals passed to `t.config.AfterFunc` are independent critical sections. A pure closure that never touches `t` is allowed (review 38 F5). Keep the harmless-refactor checks: a method moved to another file, a renamed receiver, and `defer func(){ t.mu.Unlock() }()` (nit XC30-S3).
5. **Smaller points.**
   - The audit log's default key source is `crypto/rand`: two logs built with nil readers give different tags (XC30-3).
   - The stored-digest check also rejects a `range` assignment and a pointer write to the alias (F6).

**Lead note on the standard.** After this pass, the lead grades a surviving mutant that only deliberate obfuscation reaches as a nit, unless it also survives the behavioural tests. Examples are reflection, `unsafe`, and code generation. The owner confirmed this for all later passes, in every lane (owner, 2026-12-07): such a mutant is a minor note, not a blocker. A surviving mutant that ordinary code reaches, or that also survives the behavioural tests, stays blocking.

**Lead resolution of the T2b-h stop (2026-12-06).** An instantaneous Unlock/Lock window (Unlock immediately followed by Lock, with no call in between) has no point where a behavioural test can pause, so no behavioural test can make it fail without a production hook. Those six windows (Create, NewBootstrap, Rotate before entropy, UseBootstrap, UseTicket, RevokeDevice) are accepted as pinned by `TestControlMethodsKeepUnlockDeferred` alone, which kills each of them. Every window that contains a call (Now, Random, the audit write, `grant.timer.Stop`) must still fail behaviourally.

Report to `.tmp/lane-g/report-t2b-h.md`.

### Pass T2b-i · the session table's state is reachable only under its lock (owner decision, 2026-12-07)
Branch `t3/t2b-gate`, base T2b-h as committed (the lead names the hash). Files: `terminal/gateway/internal/session/*` (production and tests). Evidence: `.tmp/lane-g/evidence-t2b-h/`, holding `agy-41.md` (Echo review 41, FAIL) and `crosscheck-t2b-h.json`.

**Owner decision: restructure instead of testing lock placement.** Since T2b-d every review has found another way an edit could misplace the table lock while the tests stay green: aliases, inline closures, goto, `defer` order, `go` statements, and windows around Random, timer Stop and the audit write. The production code has been correct throughout. The fix is structural: make a misplaced lock impossible to write, not something a test has to catch.

1. **One locked entry point (blocking).**
   - All mutable table state moves into one unexported struct, for example `tableState`, holding sessions, tickets, bootstrap, killed, callbacks and anything else the methods read or write under `t.mu` today. `Table` keeps only `mu`, a pointer to that state, and the immutable config.
   - Every `*Table` method and every timer callback reaches the state only through one helper, for example `func (t *Table) with(fn func(s *tableState))` (or a generic variant that returns values). It locks `t.mu`, calls `fn` with the state, and unlocks with `defer`.
   - The former `...Locked` helpers become methods on `*tableState`, so they cannot be called without the state, and the state only exists inside `with`.
   - Work that today runs after the lock is released, such as the OnEnd callbacks in `finish`, stays outside `with`: return what it needs from `with`.
   - No other code may hold a `*tableState` beyond the callback. It must not be stored, sent on a channel or captured by a goroutine.
2. **Behaviour is unchanged (blocking).**
   - Every rule in decisions-t2.md and every existing behavioural test must still pass unchanged: validity, Origin, Host, cookies, constant-time compare, kill switch, revocation including RevokeDevice and step-up, rotation, single use of tickets and bootstrap codes, idle refresh, audit content, and the overlap and concurrency tests.
   - Seams such as Now, Random, AfterFunc and the audit writer are called at the same points, inside or outside the lock, as today. A seam that ran under the lock still does.
   - List any test you have to change, and why.
3. **Replace the big lock-structure test with a small structural rule (blocking).** Retire the parts of `TestControlMethodsKeepUnlockDeferred` and the checker that the new shape makes unnecessary. Keep or add a short structural test that checks only these:
   - `t.mu` is used only inside `with`;
   - the state pointer field is read only inside `with`;
   - `*tableState` values do not escape the callback: no assignment to fields, globals or channels, and no `go` statement inside the callback.
   Keep the stored-digest and constant-time structure tests that are not about locking.
4. **Mutants.** In scratch copies, show that the realistic misplacements no longer compile or fail a test: state read outside `with`, `with` without its lock, an early unlock inside `with`, state escaping to a goroutine. List any that compile and pass, with a judgement.

Report to `.tmp/lane-g/report-t2b-i.md`.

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

### Pass T2b-d · the per-frame check under delayed timers (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b-c as committed (the lead names the hash). Same files as T2b. Echo review 18 passed T2b-c; the lead's cross-check then found the same delayed-timer gap as G-MUT-2 in other checks. **Tests only**, as in T2b-c: change production code only if a test shows a real defect, and show each mutant (in a scratch copy under `.tmp/lane-g/`) with the test that fails on it. Evidence: `.tmp/lane-g/evidence-t2b-c/` (`crosscheck-t2b-c.json`, `agy-18.md`).
1. **`Allowed` refuses an expired session before its timer runs (blocking; cross-check XC12-1).** `Allowed` is the check lane W makes on every frame. A test with delayed timers that calls `Allowed` first after the idle deadline, and after the absolute deadline (keep idle alive with `Touch`), expecting false and exactly one `OnEnd`; it must fail if `Allowed` becomes `t.sessions[id] != nil`.
2. **The same for `Rotate` and `MintTicket` (minor; XC12-2, XC12-3):** an expired session (timer pending) cannot be rotated into a fresh one, and no ticket is minted for it. Also `Touch` and `Get`, if they lack a delayed-timer test that calls them first.
3. **Origin and the JSON body on every method but GET and HEAD (minor; XC12-4, XC12-5, review F2):** add OPTIONS and a non-standard method (for example PURGE) to the Origin test; and a test that a DELETE, PUT, PATCH, OPTIONS or custom request without a JSON object body (no body, wrong type) is refused even with a correct Origin. Each must fail when the check is narrowed to a list of methods.
4. **The constant-time check cannot be bypassed by a call (minor; review F1, XC12-FLAKE-1):** replace the AST test's binary-expression scan with one that fails on any comparison of the input or its digest before `subtle.ConstantTimeCompare` (calls such as `bytes.Equal`, `strings.EqualFold`, `==` through an alias, a `switch` on it), or with a structural rule that `UseBootstrap` reads the input only through `codeDigest` and compares only through `subtle.ConstantTimeCompare`. Show it fails on each of the review's three bypasses.
5. **Nits, if they stay small:** the ticket expiry boundary (`now.After` vs `!now.Before`, XC12-7); the session cleanup with two sessions so only the ended one's tickets go (review F3); `Stop()` on the end and drop paths (review F3); the cross-kind token collision guards (XC12-6); other non-ASCII whitespace in cookie parts, such as U+3000, U+2028, U+0085 (XC12-MUT-B); whitespace and CR/LF in host entries (XC12-8).

### Pass T2b-e · a real bodyless request, a constant-time test that resolves names, and the lock (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b-d as committed (the lead names the hash). Same files as T2b. Echo review 22 failed T2b-d on one test gap (the lead reproduced it) and the cross-check, after a 246-mutant sweep, confirmed it and found one more. **Tests only**, as in T2b-c and T2b-d, with each mutant shown in a scratch copy under `.tmp/lane-g/`. Evidence: `.tmp/lane-g/evidence-t2b-d/` (`agy-22.md`, `crosscheck-t2b-d.json`).
1. **A truly bodyless request is refused (blocking; review F1, XC16-MUT-1).** Add `http.NoBody` (what `net/http` gives a request without a body or with `Content-Length: 0`) and `nil` to the "absent" case for POST, DELETE, PUT, PATCH, OPTIONS and a custom method, expecting 415 with the handler not called. It must fail when `needsBody` is dropped from `if needsBody || (r.Body != nil && r.Body != http.NoBody)` or narrowed to some methods.
2. **The constant-time test checks what the names mean (blocking; review F2, XC16-SOUND-1).** Resolve identifiers with `go/types` (standard library), or pin the declarations: `codeDigest` must be the package-level function whose body is only the SHA-256 of its input and a return; `subtle` must be `crypto/subtle`; `UseBootstrap` may not declare its own `codeDigest`, `subtle` or `sha256`; the input parameter is read from the function's signature, not by name. It must fail on the review's bypasses (an early return inside `codeDigest`, local shadowing, a renamed parameter with a package `value` constant) and on the earlier ones, and it should no longer break on harmless refactors (swapped arguments of `ConstantTimeCompare`, a renamed local; review F3).
3. **A rotated session expires without traffic (minor; XC16-MUT-2).** For both rotation kinds: create, rotate, then only advance the clock past the idle deadline, and past the absolute one (keep idle alive with `Touch` before rotating); `OnEnd` fires for the rotated ID. It must fail if `Rotate` does not arm the new entry's timer.
4. **The table's lock is pinned for the per-frame calls (minor; XC16-MUT-3).** Deterministic concurrent tests under `-race` for `Allowed`, `Get`, `MintTicket` and `RevokeDevice` racing `Revoke`, `Kill`, `Rotate` and expiry, plus a real-timer test (short TTLs) for the session, ticket and bootstrap timer callbacks. Report which of the cross-check's ten lock mutants each kills; any that no deterministic test can kill, say so with the result.
5. **Nits:** an expired bootstrap is dropped at once on use (review F4); kill-switch audit events pinned one by one (XC16-MUT-4); audit route labels for gate rejections and session events (XC16-MUT-5).

### Pass T2b-f · sound concurrency tests, exact Origin, full-entropy tokens (lead, 2026-12-06)
Branch `t3/t2b-gate`, base T2b-e as committed (the lead names the hash). Same files as T2b. Echo review 25 failed T2b-e on the soundness of its new concurrency tests; the lead's cross-check confirmed that and found two more surviving mutants of named controls. **Tests only**, as in T2b-c to T2b-e (production has been unchanged since T2b-c), with each mutant shown in a scratch copy under `.tmp/lane-g/`. Evidence: `.tmp/lane-g/evidence-t2b-e/` (`agy-25.md`, `crosscheck-t2b-e.json`).
1. **The concurrency tests are deterministic and cannot pass for the wrong reason (blocking; review F1-F3, cross-check F1-F4).** No real timer may fire before the test is ready: gate the `AfterFunc` wrapper on a channel the test closes after taking `table.mu` and registering `OnEnd`, and register `OnEnd` before `Create`. Wait for the timer goroutine's `OnEnd` callbacks to finish (they run after the unlock, in `finish`) before reading what ended. A contender counts as blocked only when it is waiting on `table.mu` itself, with the `Table` method as the frame directly below `sync.(*Mutex).Lock`, never on the audit sink's mutex. Every release (`pause.release`, `table.mu.Unlock`) is deferred or guarded with `sync.Once`, so a failing test never deadlocks the binary. Drop the dead `time.Sleep`, and grow the `runtime.Stack` buffer until the dump fits (review F8). Prove each fix: the review's injected 15 ms pauses no longer cause false failures, and each lock mutant still fails its test. Run `-count=200` on `internal/session` and `-race -count=50`, with the machine loaded, and report the results.
2. **Origin is exact (blocking; cross-check XC19-MUT-1).** Add a present-but-empty `Origin`, `null`, and prefixes of the configured origin (`https://alpha.invalid`, `https://alpha.invalid:88`, `https://alpha.invalid:884`) to the Origin test, setting the header directly so an empty value is really sent: 403, handler not called. It must fail on a prefix match and on an exception for `null`.
3. **Tokens carry all their random bytes (blocking; XC19-MUT-2).** With a random source that never yields a zero byte, a session ID, a ticket and a bootstrap code decode to at least 16 bytes with no zero byte; it must fail when `tokenLocked` reads fewer random bytes than it encodes (for example `raw[:8]` or `raw[:15]`).
4. **The constant-time test pins the comparison and the method (blocking; review F5, F6, cross-check F5).** The input digest may only be compared against the stored bootstrap digest (an extra `ConstantTimeCompare` of the input against anything else fails the test); only `(*Table).UseBootstrap` is inspected, and a second declaration named `UseBootstrap` fails it; `var code = t.bootstrap` and a direct `t.bootstrap.digest[:]` are accepted (review F7).
5. **The remaining lock mutants (minor; XC19-MUT-3, review F4 and its Touch note):** deterministic tests for `UseTicket`, `Kill`, `Rotate`, `Touch` and `Revoke`, and for the early-unlock shape (`Lock(); Unlock()` then unprotected work) of `NewBootstrap`, `ClearKill` and `OnEnd`.
6. **Nit:** the audit rejection reasons and labels the cross-check lists (XC19-MUT-4).

### Pass T2c-c · close that cannot hang, no orphans, tests that can fail (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c-b as committed (the lead names the hash). Same files as T2c. Review 14 failed T2c-b, and the lead's cross-check confirmed its findings and added more. The evidence (report, experiments, cross-check with reproductions) is in your worktree at `.tmp/lane-w/evidence-t2c/`: read `review-14.md` and `crosscheck-t2c.json` (`verified`, `newFindings`, `nits`) before you start. Every item is a fix with the six questions and a regression test that fails on T2c-b, unless it says tests only. For tests-only items, show in the report the mutant you applied in a scratch copy under `.tmp/lane-w/` and the test that fails on it.
1. **The master stays in Go's poller (blocking; F1).** No `Fd()` on the master anywhere: do every ioctl through `SyscallConn().Control` so the descriptor stays non-blocking, `Close` interrupts a pending `Read` or `Write`, and nothing races descriptor reuse. Test: a job in its own process group that ignores HUP and TERM keeps the slave open; `Close` returns within its limit, a `Read` pending at that moment returns, and the master is closed. Also a test that a `Write` blocked on a full input queue is interrupted by `Close`. (On macOS the slave is revoked when the session leader exits, so the review's `review_deadline_test.go` removes `Setctty` to make macOS behave like Linux; the lead reruns everything on Linux.)
2. **Children get default signal handling even when the gateway inherited ignored ones (blocking; F2, rule 13).** Go keeps an inherited `SIG_IGN` through exec and `signal.Reset` does not undo it. Detect it with `signal.Ignored` for SIGHUP and SIGINT (and any other signal the close path relies on) and make sure children start with default handling; the cross-check proved one way (a `signal.Notify` on those signals once, before the first start) leaves the gateway's own behaviour unchanged. Test: run the close path from a helper process started with SIGHUP ignored; the shell must trap HUP and drain. After this, no test may depend on how the runner handles SIGHUP.
3. **Every process group of the session is ended (blocking; cross-check X9-W1).** With dash job control (the Delta's `/bin/sh`) each `cmd &` gets its own group and dash does not pass SIGHUP to it, so an ordinary background job outlives `Close` as an orphan. On close, signal every process group that belongs to the terminal's session, escalating HUP, TERM, KILL within the limit, and keep going after the shell is reaped while any member is left (this also covers X1: a HUP-ignoring job in the shell's own group). Enumerate the session's processes with the standard library only (Linux: the session field of `/proc/<pid>/stat`; macOS: `kern.proc` through `syscall`), re-enumerate each round, and never signal a group that no longer has a member in that session (F9, pid reuse). Tests with `/bin/sh` and, where present, dash and bash: a plain background job, a HUP-ignoring background job, and a job in the shell's own group, each gone after `Close`. If macOS cannot enumerate a session's processes with the standard library, stop and report what you tried.
4. **Foreground-group signalling has a test that fails without it (blocking, tests only; F3).** A foreground job in its own group that ignores the kernel hang-up but not TERM; the test must fail with the foreground-group signal removed (term.go around 168-170).
5. **Drain to EOF has a test that fails without it (blocking, tests only; F4).** A test that fails if the drain loop stops when the child exits instead of at EOF. A real PTY can only show this on Linux, so test the loop through a seam (an injected reader that still yields bytes after the child has exited), and add the real-PTY lingering-holder test for Linux (build-tagged or skipped elsewhere); the lead runs it on the Delta.
6. **The output gate has a test that fails without it (blocking, tests only; cross-check mutation b).** Removing the gate check on the output flush path (around wsterm.go 261 and 285) must fail a test; today it fails only when both are removed. Then do the same for every gate check site (around 102, 195, 203, 212, 222, 261, 285): list each site and the test that fails when that check alone is removed. If a check is truly redundant with another on the same path, say so with the mutation result; do not remove security checks. This covers X9-W2 (a resize after revocation gets 1008 and is never applied).
7. **Minors:** F5 make the close window real (a stalled peer cannot hold the handler or `Shutdown` past a stated bound; the vendored `CloseNow` returns early once `Close` has begun), with a test; F6 refuse resize values outside 1 to 1000 for rows and cols the same way as any other invalid control message, with a test; F7 the environment test sets `TERM=dumb` and clears `COLORTERM` in the runner's environment so it fails without the overrides, and fixes its comment (`test -t` is not a controlling-terminal check); F8 rule 7's macOS coalescing must coalesce: show it with a flood of tiny writes (the E19 case), count user plus system CPU, and make a test fail when the coalescing is removed; if no pause measurably helps, stop and report your numbers (rule 7 is the owner's); X2 `Wait` returns the child's real exit status when `Start`'s context ends, with a test.
8. **Nits:** X3 the deadline branch always sends SIGKILL before closing the master (and limits below a small floor are refused); X4 test cleanups SIGKILL the child's group and pid if they are still alive after `Close`, so a failed or mutated run never leaves a spinning shell behind; X9-W3 tests for the single-attach 409 and for `Shutdown` arriving during `websocket.Accept`; F11 the escalation test asserts `Wait`'s signal-exit contract. F10 (explicit environment) is for the wiring pass.
9. **Loopback:** as in T2c-b, your sandbox refuses `httptest` listeners; report `internal/wsterm` as lead-run, and run everything else yourself.

**Lead resolution of the first T2c-c stop (session enumeration in the sandbox).** Your sandbox refuses the macOS process-table sysctl (`kern.proc.*` gives "operation not permitted"); outside the sandbox it works, and Linux `/proc` is readable. Treat it like loopback: put session enumeration behind a small seam (for example `func sessionProcesses(sid int) ([]proc, error)` returning pid and process group), test the close and escalation logic of item 3 against a fake enumerator with RED first, and write the real enumerators (Linux `/proc/<pid>/stat`; macOS `kern.proc` through the standard `syscall` package only, no cgo) with their own tests that you mark **lead-run** in the report, like `internal/wsterm`. Make those real tests fail loudly, never skip, when enumeration is refused, so a refused call is never mistaken for an empty session. If enumeration fails at close time in production, fall back to today's signalling (foreground group and the shell's group, with escalation) and say so in a comment. Keep the F1 work you already did, and finish items 1 to 8 with full verification. Your F8 four-byte-write measurements (about 6.6k reads against 222k without the pause, and lower CPU) are the basis for item 7's F8 test: the read count is a steadier signal than time.

### Pass T2c-d · the last untested checks, and Close held to its limit at scale (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c-c as committed (the lead names the hash). Same files as T2c. Echo review 21 failed T2c-c on two untested checks (the lead reproduced the first with the full socket suite) and judged the production code strong; the lead's cross-check confirmed them and found one more blocking gap and some minors. Evidence: `.tmp/lane-w/evidence-t2c-c/` (`agy-21.md`, `crosscheck-t2c-c.json`). Six questions and RED first for fixes; for tests-only items show each mutant in a scratch copy under `.tmp/lane-w/`. Loopback and real enumeration stay lead-run as before; every test kills what it starts, even when it fails.
1. **The pre-upgrade gate has a test (blocking, tests only; review R15-1, W15-2).** A session that is not allowed before the upgrade gets 403, no WebSocket, no attach used, and the caller keeps its terminal. It must fail when `|| !b.gate.Allowed(sessionID)` is removed. A listener-free `httptest.NewRecorder` test is enough.
2. **The deadline branch's own SIGKILL is tested (blocking, tests only; review R15-2, W15-7).** A test in which the kill timer cannot have sent SIGKILL before the deadline (for example through the enumerator or signal seam), so removing `p.signalJob(syscall.SIGKILL, groups)` from the deadline branch fails it.
3. **The close window bounds a socket whose input side already stopped (blocking, tests only; W15-3).** After the input path stops the socket itself (an invalid resize, or a revocation seen in `readInput`) and no read is pending, a stalled peer still cannot hold the handler or `Shutdown` past the window; the test must fail without the transport close in `stop()`.
4. **Close is held to its limit at scale (minor; cross-check).** Start the deadline before the first HUP round, check it inside `signalJob`, and enumerate once per round rather than once per group, so a session with hundreds of process groups still closes within `CloseTimeout` (and never returns nil after overrunning it). Test with a seam that makes enumeration slow or the group count large.
5. **Minors:** R15-3 a test that seeds stale groups so the fallback after a failed round-2 enumeration fails without `clear(groups)`; W15-1 the coalescing ceiling separates real code from the no-pause mutant with and without `-race` (the cross-check measured real code under 6.2k reads and the mutant at 24k or more with `-race`, so about 15k works); W15-4 test cleanups SIGKILL the child's group and pid even when `Close` hangs (register the kill before calling `Close`, or call `Close` with its own deadline); W15-5 a failed `websocket.Accept` with the right Origin (a plain GET or a bad key) does not use up the attach; W15-6 frames between 32,769 and 65,536 bytes are accepted (the 64 KiB read limit).
6. **Nits:** R15-4 an empty macOS process table is an error, never an empty session; default handling for inherited ignored SIGTSTP, SIGTTIN and SIGTTOU too; W15-8 the pre-upgrade 503 after `Shutdown`; W15-9 the 1,024-byte control-message bound.

### Pass T2c-e · the Linux flake is the test's own race; the deadline and signal checks get tests (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c-d as committed (the lead names the hash). Same files as T2c. The lead's cross-check of T2c-d (`.tmp/lane-w/evidence-t2c-d/crosscheck-t2c-d.json`) traced the lead's 1-in-40 Linux failure of `TestLeadRunLinuxLingeringSlaveHolder` ("post-reap tail missing") to the test script, not to `Close`, and found three checks that survive mutation. Production code changes only where an item says so. Six questions and RED first for fixes; for tests-only items show each mutant in a scratch copy under `.tmp/lane-w/`. Loopback and real enumeration stay lead-run; every test kills what it starts, even when it fails.
1. **The lingering-holder test has no race (blocking, test only; W22-1, W22-SIG-1).** The holder is forked inside the HUP trap and only ignores HUP when its own `trap "" HUP` runs. When the session leader exits straight after, the kernel's controlling-tty hang-up (`disassociate_ctty`) can kill it first. Make the shell ignore HUP before it forks the holder, so the holder inherits the ignore: `trap 'trap "" HUP; (sleep 0.1; printf late || exit 3; printf held > "$1") & …'`. Keep `printf late || exit 3`. Leave a clear margin between the holder's sleep and the first TERM round (closeLimit/4), and say in a comment why the ignore comes before the fork. The lead reruns it many times on the Delta.
2. **The deadline checks fail without themselves (blocking, tests only; W22-SIG-2).** These tests use the enumerator and signal seams, not real processes:
   - (a) the HUP round counts against the deadline: many groups with slow signals return `DeadlineExceeded` near the limit, and they must fail when the HUP round gets `time.Time{}` instead of `limit`;
   - (b) the fast-path overrun check: child and reader already done, enumeration slower than the limit, must not return nil;
   - (c) the post-loop overrun check: the last `sessionAlive` overruns and finds nothing, must not return nil.
   Each test fails on its own mutant only.
3. **A gateway whose job-control signals start at default keeps them (blocking, test only; W22-SIG-3).** A test fails when `if ignored {` becomes `if true || ignored {`. A child-process test is fine, lead-run if the sandbox refuses it.
4. **Gateway as a background tty job (nit, documentation; W22-SIG-4).** Catching an inherited-ignored SIGTTOU/SIGTTIN changes the gateway's own behaviour under `tostop`. As a background tty job, its writes and reads would restart forever. Leave the code as it is: the gateway runs as a service with no controlling tty. Say so in the code comment and in `terminal/docs/decisions-t2.md` (rule 14's note): the gateway must not run as a background job on a terminal.
5. **32-bit Linux builds cannot corrupt the stack (minor, production; W22-SIG-5).** `signals_linux.go`'s `[4]uintptr` sigaction buffer is 16 bytes on linux/386 and arm, but the kernel writes 20 there. Restrict that file to the 64-bit Linux targets with a matching layout, `//go:build linux && (amd64 || arm64 || riscv64 || loong64 || ppc64le || s390x)`. Add a fallback for every other Linux target that fails closed: `Start` returns an error naming the unsupported target. Never guess a layout. Check by building linux/amd64, darwin/arm64 and linux/386: the 386 build compiles, and its `Start` errors.

Report to `.tmp/lane-w/report-t2c-e.md`.

### Pass T2c-f · SIGTERM always comes before SIGKILL, and no scan after the deadline (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c-e as committed (the lead names the hash). Same files as T2c. Echo review 31 of T2c-d (`.tmp/lane-w/evidence-t2c-d/agy-31.md`) found two production issues in `Close`, both from T2c-d item 4. When T2c-d moved the timers ahead of the first HUP round, it moved the TERM and KILL timers along with the deadline. Six questions and RED first.
1. **TERM before KILL, with its drain grace (blocking; review 31 F2).** Keep `limit` and the deadline timer anchored at `Close` entry, as T2c-d requires. Arm the TERM and KILL rounds only after the first HUP round returns, from the budget that remains. TERM must always be sent before KILL, and a job must get some drain time after HUP before TERM. If the remaining budget is too small for both, the deadline branch decides, as today. A test with a seam that makes the HUP round take more than closeLimit/4, and another that takes more than closeLimit/2, both under closeLimit, must observe HUP, then TERM, then KILL in that order, never KILL without TERM. Both fail on T2c-e. Review 31 reproduced the bug as 12 of 20 runs sending SIGKILL straight after HUP, with a 100 ms limit and a 60 ms scan.
2. **No enumeration after the deadline (minor; review 31 F3).** Check `limit` before `p.sessionAlive()` in the loop condition, so a round that ran out of budget does not start one more scan before `finishDeadline()`. A seam test counts the enumerations after the limit. Keep T2c-e's test for the post-loop overrun check.

Report to `.tmp/lane-w/report-t2c-f.md`.

### Pass T2c-g · Close becomes one explicit sequence of phases (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c-f as committed (the lead names the hash). Same files as T2c. Evidence: `.tmp/lane-w/evidence-t2c-ef/`, holding `agy-35.md` (Echo review 35, FAIL) and `crosscheck-t2c-ef.json` (the lead's cross-check). Six questions and RED first.

**Lead resolution: rewrite, not patch.** This is the fourth round on `Close`'s escalation, and each round has found a new way its timers race:
- the TERM and KILL timers were armed before HUP (T2c-d);
- `poll.C` starves `terminate.C` when scans are slow, so TERM is skipped and the limit overrun: review 35 F2, 11 of 20 trials at 400 ms with 100 ms scans;
- a slow TERM round gets no grace before KILL (F3);
- the KILL gate has no test (F1, W27-1);
- one empty scan is taken as proof that the session is gone, while a process that forks and exits between the two steps of the scan escapes. That is XC27-CLOSE-1: on the Mac, `Close` returned nil 3 times in 10 with a live member still in the shell's own group.
The rules stay as they are: rules 6 and 14, T2c-c item 3, and T2c-d item 4. Only the mechanism changes.

1. **One sequence, driven by the clock (blocking).** Replace the `select` over the terminate, kill, poll and deadline timers with an explicit sequence in one loop:
   - Compute `deadline = entry + closeLimit` once, at entry.
   - **HUP round.** It is budgeted by the deadline, as today.
   - **Drain.** `termAt = max(entry + closeLimit/4, hupEnd + closeLimit/16)`, capped below the deadline.
   - **TERM round** at `termAt`.
   - **Grace.** `killAt = max(entry + closeLimit/2, termEnd + closeLimit/16)`, capped below the deadline.
   - **KILL round** at `killAt`.
   - **Deadline.** At the deadline, `finishDeadline` runs as today.
   Each pass of the loop:
   1. reads the clock once;
   2. scans once;
   3. checks the done rule (item 2);
   4. runs the one step that is due, checked in the order deadline, then KILL, then TERM, so a later step never runs before an earlier one;
   5. sleeps until the next due time or the 5 ms poll, whichever is sooner, while still waking on child exit or reader EOF. Use one timer per wait and no fairness-dependent `select` between due times.
   KILL is sent only after a TERM round has completed, except by the deadline branch after an overrun. Tests use the enumerator and signal seams to cover slow HUP rounds (more than closeLimit/4, and more than closeLimit/2), slow scans (5 to 100 ms), a slow TERM round, and 400 groups. Each test records the signal order and asserts all of these:
   - the order is a prefix of HUP… TERM… KILL…;
   - TERM is never missing when KILL is sent, unless the deadline branch sent it;
   - there is at least closeLimit/16 between HUP and TERM, and between TERM and KILL, when the budget allows;
   - Close never returns nil after the limit.
   Review 35 F2's real-shell case runs lead-run: a background job that ignores HUP and TERM, with slow real enumeration.
2. **An empty scan is confirmed before Close is done (blocking; XC27-CLOSE-1).** After child and reader are done, Close returns only when both hold:
   - two consecutive scans, at least 10 ms apart, are empty;
   - `kill(-g, 0)` returns ESRCH for every group seen in the last non-empty scan.
   Otherwise the sequence carries on. If a recorded group answers but no longer belongs to the session, never signal it. Let the sequence reach the deadline, where `finishDeadline` signals only groups found in the session. The same rule applies to the fast path at entry. Tests:
   - a seam that makes one scan empty while a member still exists;
   - the lead-run real hopper from the cross-check (`hop.sh`): fork a successor and exit, ignoring HUP and TERM. It must leave no process, 20 runs out of 20, on macOS and Linux.
3. **Test hygiene (minor; review 35 F4, F6).** The signals test never signals a PID it already reaped: gate `cmd.Cancel` on the reaped flag. The unsupported-Linux test calls Start twice.
4. **Keep** every T2c-c to T2c-f test that still applies, and adapt the ones that named the removed timers. List each test you remove or rewrite, and why.

Report to `.tmp/lane-w/report-t2c-g.md`.

### Pass T2c-h · keep killing what each fresh scan finds; empty means repeatedly empty (lead, 2026-12-06)
Branch `t3/t2c-pty`, base T2c-g as committed (the lead names the hash). Same files as T2c. Evidence: `.tmp/lane-w/evidence-t2c-g/`, holding `agy-44.md` (Echo review 44, FAIL) and `crosscheck-t2c-g.json`. T2c-g's sequence holds: TERM always comes before KILL, with grace, and no step runs early. But a job that keeps forking escapes the confirmed-empty rule and the single KILL round:
- XC36-CLOSE-1 and XC36-1: a hopper that forks into a new process group each time made Close return nil before any TERM or KILL, 4 times in 10 on macOS. Two non-atomic scans both missed it mid-fork, and the probe of its old, emptied group answered ESRCH.
- Review 44 F3: after the one KILL round, nothing is sent until `finishDeadline`.
Six questions and RED first.
1. **Kill what each fresh scan finds, from killAt to the end (blocking; review 44 F3, XC36-CLOSE-1, XC36-1).** From the moment the KILL round is due, every pass of the loop that scans and finds members sends SIGKILL to each group in that fresh scan. Only groups the scan found are signalled, never a recorded group. This continues until Close is done or the deadline. A process that received SIGKILL cannot fork, so a hopper converges. The deadline branch still makes its own fresh-scan KILL.
2. **Empty means repeatedly empty (blocking; XC36-CLOSE-1, XC36-4).** A group probe answering ESRCH is no longer proof that the session is empty. Close is done only after three consecutive empty scans spanning at least 20 ms, taken after child and reader are done. Every Close that ends before its KILL round also ends with one final fresh scan-and-KILL. That way a member that a non-atomic scan missed during HUP or TERM is killed, not left. Rules 6 and 14 already require that nothing in the session survives Close. Remove `lastGroups` and the probe if nothing else needs them, and say what you removed.
3. **Tests.**
   - A seam test where a member changes group every scan and a scan misses it at random. It must fail on T2c-g.
   - The lead-run real hoppers: the cross-check's group hopper (`set -m` inside the hop) and T2c-g's hopper. Each runs 20 times out of 20 on macOS and on Linux, and leaves no live session member in 50 later scans.
   - The deadline guards fail without themselves (review 44 F1, F2, F4; XC36-3): the loop-top check before the scan, the post-probe and confirm checks, and the cap below the limit in `afterRound`.
4. **Test hygiene (minor; review 44 F5, F6, XC36-2).**
   - `closeProcess`'s own hang guard returns a distinct error, never `context.DeadlineExceeded`, so a hung Close cannot pass as an allowed deadline.
   - `TestDefaultJobControlSignalsStayDefault` uses a handshake between its stop signals and cannot race on an oversubscribed CPU. It never cancels or signals after the helper is reaped. It retries `Wait4` on EINTR.
5. **State the limit in `terminal/docs/decisions-t2.md` (rule 14 note).** Without kernel containment, such as Linux cgroups, Close is best-effort against a deliberately evasive process tree. It repeats kill-and-rescan until the deadline. Containment is a separate owner decision.

**Owner decision (2026-12-07): best-effort cleanup is accepted.** The gateway gets no cgroup containment. After T2c-h, a deliberately fast-forking job that moves to a new process group on every hop survives Close on Linux in about 3 runs out of 20; on macOS it survived none of 40 runs. That is the documented limit, not a defect. The changing-group hopper test therefore must not fail when such a member survives. It asserts that Close returns within its limit plus scheduling slack and never hangs, logs the survival count, and cleans up what is left. The same-group hopper test (T2c-g's) keeps its 20 out of 20 bar on both systems. Rule 14's note records the decision.

Report to `.tmp/lane-w/report-t2c-h.md`.

**Next pass for lane W (proposal only, not started):** the tmux lifecycle (D35, D51: `lab-term-*` names, list, end, idle limit, cap per machine, D53 take-over), which needs its own brief.

## After both passes (lead)

Each pass gets a security review (owner, 19:00: agy Gemini Neon on the Echo, `gemini-4-neon-xhigh`, checked by the lead) plus the lead's cross-check, and the lead reruns the Go suite on the Delta (Linux) before merging. Then a short wiring pass puts the two together in `cmd/gateway` behind the gate, still running only on loopback in tests, and the owner reviews the security code before it runs anywhere else.

Report to `.tmp/<lane>/report-<pass>.md` with the AGENTS.md §6 template, repeated as your final message.

### Pass T2b-j · the restructure's rule closes its gaps (lead, 2026-12-07)

Branch `t3/t2b-gate`, base T2b-i as committed (798821c). Same files as T2b-i. Evidence: `.tmp/lane-g/evidence-t2b-i/`, holding `agy-48.md` (Echo review 48, FAIL) and `crosscheck-t2b-i.json` (the lead's cross-check, XC48-1 and XC48-2). Production code was correct at T2b-i, so this pass is tests only, except where item 2 allows a change. Show every mutant in a scratch copy under `.tmp/lane-g/`, and name the test that fails on it. `with` keeps the signature the owner approved: `func (t *Table) with(fn func(s *tableState))`.

1. **One locked entry per operation (blocking; review F1).** The rule requires each exported `Table` method, and each timer callback, to call `t.with` exactly once. The call may not sit in a loop or a branch that can repeat it. This restores what T2b-h pinned: the six split-lock mutants from T2b-g and T2b-h, written as two `with` calls, must each fail.
2. **End callbacks run after the unlock, by structure and by behaviour (blocking; review F2, XC48-1).**
   - Each wrapper that can end a session declares `var ended endings` and `defer ended.finish()` before its `t.with` call. The rule checks this, and checks that neither `finish` nor a callback is called inside a `with` literal.
   - Add a behavioural test for each of Allowed, Get, Touch, MintTicket and UseTicket: an `OnEnd` callback that calls back into the table while a delayed expiry is discovered. It must not deadlock (use a watchdog).
   - The builder may instead move the `ended` bookkeeping into one private helper called by every wrapper, if that keeps `with` unchanged. Say which.
3. **State cannot leave `with` (blocking; review F3, F4, XC48-2).**
   - No value receivers on `tableState`.
   - `tableState` is built only in `New`. `Table` has exactly its declared fields, with no embedding.
   - A pointer, map, slice or func reached through the state may not be assigned to a variable declared outside the `with` literal, returned from it, sent on a channel or captured by a goroutine. Copies of value types (`Session`, strings, bools, numbers) may. Use `go/types` from the standard library if the rule needs types.
   - Add a `-race` test where Get and Touch overlap on one session. It must fail with "DATA RACE" on XC48-2's mutant (Get returning the `*entry`).
4. **Minors (review F5, F6).** UseBootstrap's stored-digest check is pinned again to its own receiver's state. Audit records stay inside `with` for Create, Rotate, MintTicket and UseTicket: a test pauses the audit sink for these, as T2b-g did for Revoke.
5. **The rule stays small and accepts harmless refactors.** These must still pass: a moved method, a renamed receiver, a pure helper. Report the rule's size in lines. Under the owner's mutation standard, a mutant that only deliberate obfuscation reaches (reflection, `unsafe`, code generation, aliasing tricks) is a minor note: list those in the report, without rules for them.

Report to `.tmp/lane-g/report-t2b-j.md`.

### Pass T2b-k · behaviour tests guard the session table; the rule stays small (owner decision, 2026-12-07)

**Owner decision.** After three rounds in which reviews kept finding holes in the code-shape rule (reviews 48 and 51, cross-checks XC48 and XC51), the owner chose to "pin every security property with behaviour tests and keep a small rule". From now on, for `internal/session`, a mutant is blocking only if it changes behaviour that a test can observe. Examples: a killed table creating a live session, a bootstrap code or ticket admitted twice, a revoked or expired session still allowed, an end callback running under the lock (re-entrant deadlock), or a data race seen by `-race`. A mutant that only changes the code's shape without changing any of those is a minor note. The obfuscation standard of 2026-12-07 still applies.

Branch `t3/t2b-gate`, base T2b-j as committed (e777fd0). Same files as T2b-i. Evidence: `.tmp/lane-g/evidence-t2b-j/`, holding `agy-51.md` and `crosscheck-t2b-j.json`. The cross-check's repro tests are under `.tmp/xcheck51/`: read them, but write your own. Production code changes only where an item says so.

1. **Shrink the rule (blocking).** `lock_structure_test.go` keeps only these rules:
   - `tableState` is reached only through `t.with`;
   - `with`'s body is Lock, deferred Unlock, then the callback;
   - no exported `Table` method calls another one under the lock;
   - no goroutine is started inside a `with` literal.

   Everything else from T2b-i and T2b-j's rule goes: the single-entry count, the escape typing and the endings ordering. Aim for under 150 lines, and report the size. All of review 51's harmless refactors must pass: moved methods, renamed receivers, extracted pure helpers, multi-file layouts.
2. **Behaviour tests for every security property (blocking).** Write them deterministically where the existing pause seams allow it, and as bounded stress tests run under `-race` otherwise. Each must fail on the matching mutants from reviews 48 and 51 and the XC48 and XC51 cross-checks: the split `with` through a helper or an IIFE, `finish` moved inside `with`, `*entry` escaping in a struct, a helper's goroutine capturing the map, and value receivers.
   - Kill against Create, and against NewBootstrap: no session or bootstrap survives a Kill.
   - Bootstrap and tickets are single-use under contention: at most one winner over many rounds.
   - Revoke and RevokeDevice against Allowed, Touch, MintTicket and UseTicket: nothing is allowed after the revoke returns.
   - Expiry found by any per-frame call, with a re-entrant OnEnd: no deadlock (watchdog).
   - Get, Touch and Rotate overlapping under `-race`.

   List every mutant you tried and the test that fails on it. Name any mutant no behaviour test can catch, and say why it is harmless.
3. **Flakes:** run the session package `-count=200`, and `-race -count=20` with 8 CPU burners (stopped after). Stress tests must fail reliably on their mutants: report the failure rate over 10 runs per mutant.

Report to `.tmp/lane-g/report-t2b-k.md`.

### Pass T2c-i · nothing in the session's own group survives a nil Close; the last guards tested (lead, 2026-12-07)

Branch `t3/t2c-pty`, base T2c-h as committed (8c0656b). Same files as T2c. Evidence: `.tmp/lane-w/evidence-t2c-h/`, holding `agy-47.md` (Echo review 47, FAIL) and `crosscheck-t2c-h.json`. The cross-check's harnesses are under `.tmp/xcheck47/`: read them, but write your own tests. Fixes get the six questions and RED first. For tests-only items, show each mutant in a scratch copy and name the test that fails on it. The owner's decisions stand:
- best-effort cleanup, without cgroups;
- a process that keeps moving to new groups may escape;
- **a process that stays in the session's own group must never survive a Close that returns nil**;
- the mutation standard of 2026-12-07.

1. **The same-group escape (blocking, a fix; XC47-CLOSE-1).** On the early-completion path, the leader dies on HUP, then three confirming scans and the final sweep all miss a same-group hopper under load. Close returns nil without ever sending KILL. It reproduced 15 to 78 times in 400 runs with 10 parallel sessions.
   - Fix it so that a nil Close means the session's own process group (the leader's pid) has been sent KILL, and confirmed gone, after the leader exited. Confirm it with an `ESRCH` from `kill(-sid, 0)` or the equivalent. A non-atomic scan is not enough.
   - Explain why this cannot signal an unrelated group, given that pids are not reused while a group with that id exists. Answer the six questions.
   - Add a lead-run real-process test with a leader that dies on HUP and a strict same-group hopper, run in parallel sessions (10 × 40 at least). It must leave zero survivors with nil Close, and fail on T2c-h.
2. **No fallback kill from a failed final scan (blocking, a fix; review F3, F2, XC47-MUT-6, T2c-h-M04d).**
   - A final sweep whose scan fails never signals the foreground group or the shell pid, and never ends Close with nil. It invalidates the confirmation instead, and Close keeps escalating.
   - Never send KILL before TERM outside the deadline branch (review F3a).
   - If a missed member persists, the phase moves on correctly (review F3b).
   - Test each case with seams.
3. **TERM before KILL for groups found late (blocking; XC47-ORDER-1).** A group first seen after the TERM round still gets TERM, with grace, before KILL, unless the deadline branch applies. Test it with seams.
4. **Guards each fail a test (blocking, tests):**
   - the final-sweep KILL budget (review F1, XC47-MUT-3), with a slow 400-group sweep against the limit;
   - the `emptySince` and `emptyScans` resets after a failed sweep (review F4, XC47-MUT-4 and MUT-5, T2c-h-M09b);
   - the reaped-child pid guard in the fallback (review F5);
   - the `member.group > 1` guard (review F6). Test it with seams only: a fake enumerator that returns 0 and 1. Never signal 0 or 1 for real.
   - `phase = deadlinePhase` (review F7): no busy spin after `killAt`.
5. **Minors and nits.** Review F8 and F10, review F9 (the measuring hopper test also requires the session leader gone), and the cross-check nits, where cheap. List the rest.

Report to `.tmp/lane-w/report-t2c-i.md`.

### Pass T2c-n · the own-group TERM-after-KILL rule fails a test (lead, 2026-12-07)

Branch `t3/t2c-pty`, base T2c-m as committed (d4c08de, rebased on main; the lead names the hash). Built on the Alpha. **Tests only.** Evidence: `.tmp/lane-w/evidence-t2c-n/agy-85.md` (review 85: production clean; FAIL only on F1). Owner bar (2026-12-07): close cleanup at the Continuity level; rare-case findings are minor.

1. **TERM never follows KILL in the own-group step (blocking; F1).** Add a test where a hidden own-group member survives after the leader dies on the scheduled SIGKILL, so the own-group step runs after KILL. Reverting the shared `termed[p.PID()]` history to a separate own-group TERM timer (review 85 mutant M2a) must fail it.
2. **The per-group TERM grace in the own-group step (minor; F2).** If cheap in the same test file: a hidden own-group member first TERMed at or after `killAt` keeps its grace; mutant M2d (`>= 0`) must fail.

Show each mutant in a scratch copy and the test that kills it. F3 to F5 stay minor; no other work. Run Go with the section 5 environment. Report to `.tmp/lane-w/report-t2c-n.md`.

### Pass T2c-m · Close keeps its phase order and never signals a freed group (lead, 2026-12-07)

Branch `t3/t2c-pty`, base T2c-l as committed (ff419bc, the lead names the rebased hash). Built on the Alpha (it has zsh, dash and bash); Linux runs are lead-run on the Delta. Evidence: `.tmp/lane-w/evidence-t2c-m/agy-78.md` (review 78 of T2c-i to T2c-l: FAIL; the lead read `term.go` and confirmed F1 to F3). **Production fixes are authorized for F1 to F3** (they restore the designed rules, decisions-t0 and the T2c-h/T2c-i briefs); answer the six questions for each, RED first.

1. **The final sweep keeps the phase order (blocking; F1).** A member found by the final fresh scan is escalated only as far as the current phase allows: HUP grace first, TERM no earlier than `termAt`, KILL no earlier than `killAt`. Never TERM before the HUP grace or KILL before `killAt` because a sweep ran.
2. **The own-group step keeps the order and the budget (blocking; F2).** Never TERM after KILL; never KILL the own group before `killAt`; never cut the grace promised before `killAt`; a session already dead before the limit returns nil, not `DeadlineExceeded`.
3. **Never signal a freed group (blocking; F3).** Signal `-PID` (the session's own group) only while that group is known to exist: before the leader is reaped, or while a fresh enumeration shows members in that group. Once the leader is reaped and no member remains, latch the group as gone and never signal `-PID` again, in the loop or in `finishDeadline`, matching `snapshotGroups`' existing rule (`TestFallbackNeverSignalsReapedPID`). A clean Close after a natural or HUP exit returns as soon as the confirmation scans allow, with no fixed 5/16 wait.
4. **Every guard fails a test (blocking; F4 to F9):** the post-final-scan and post-final-kill deadline checks, the `!ownGone` latch, each own-group guard (with an observing `ownGroupSignal` fake, not a silent ESRCH stub), `child==nil` and `reader==nil` in the empty-confirmation count, the post-scan deadline check, and the strict same-group hopper test must not accept `DeadlineExceeded` nor let its watchdog fire mid-trial.
5. **Minors (F10, F11):** zombie members of the own group on Linux (treat them as gone, as `parseProcStat` does); a seam test for the `foreground()` `group > 1` guard (never `kill(0)` or `kill(-1)`; run such a mutant only in a child process so it cannot signal the test runner).

Shell matrix from T2c-l (sh, dash, bash, zsh login) for every Close test. Report the 10-run idle and loaded rates per shell. Run Go with the section 5 environment; the lead runs real enumeration and Linux. Report to `.tmp/lane-w/report-t2c-m.md`.

**T2c-m stop 1, lead resolution (2026-12-07).** The builder stopped correctly: item 3 and T2c-i item 1 (`TestCloseOwnGroupHiddenByEveryScan`) both stand, and they meet on one fact. A process group ID cannot be reused while any process is in that group, so after the leader is reaped a successful signal-0 probe of `-PID` is evidence that the group still exists with hidden members; an `ESRCH` probe proves it is gone. Resume with this rule:
- **After the reap, probe before any real signal.** The first own-group call after the leader is reaped is always `ownGroupSignal(0)`. `ESRCH` latches the group as gone: no TERM or KILL to `-PID` after that, in the loop or in `finishDeadline`, and a clean Close returns as soon as the confirmation scans allow.
- **A successful probe authorizes the next step only.** TERM or KILL `-PID` (in phase order, item 2) only right after a probe in the same pass reported the group present, or while a fresh enumeration shows members in it. Probe again before each later signal, and after the KILL as today.
- **Signal 0 is not a signal for item 3.** A probe cannot affect a reused group. The new regression `TestCloseNeverSignalsAlreadyReapedAbsentOwnGroup` keeps its intent: it must see no TERM and no KILL, and allows signal-0 probes; adjust only that assertion, and keep its timing check.
- **The remaining race is named, not hidden.** A group could empty and its ID be reused between a successful probe and the next signal only after a full PID wraparound in that gap; this is the same snapshot-then-signal race the other groups already accept in `snapshotGroups`. Say so in a comment at the probe.
- Pinning the group by deferring the reap was considered and is not authorized here: it changes when `Wait` returns.

### Pass T2c-l · the dash drain on macOS explained; zsh joins every shell test (lead, 2026-12-07)

Branch `t3/t2c-pty`, base T2c-k as committed and rebased on main (the lead names the hash). Built on the **Charlie** (Linux) in a lane clone, with Go 1.27.4 at `~/sdk/go1.27.4/bin` (put it first on PATH) and the AGENTS.md section 5 environment. The macOS runs are lead-run. Evidence: `.tmp/lane-w/evidence-t2c-l/` holds the lead's real-process run of T2c-k on the Alpha (`w-leadrun.log`; race run 1 in `go-w-d1.log` FAILED `TestCloseDrainSlowDashWriter` 10 of 10 at load about 2, race run 2 in `go-w-d2.log` passed all 119) and the T2c-k report.

1. **Why dash loses its shutdown output (blocking; diagnosis first).** In the failing run every dash lane logged the hang-up at once, then the drain marker never appeared and Wait reported `signal: killed`, while sh and bash passed in the same run. Find the cause from the code, the logs and the shells' documented behaviour (how dash, bash, macOS `/bin/sh` and zsh handle SIGHUP and traps when the PTY master hangs up, and with job control). Write it down with evidence. Then:
   - if the fixture's assumptions are wrong for dash (for example a trap that dash does not run after a hang-up, or a write to the dead terminal), fix the fixture, tests only;
   - if the gateway's Close kills a shell that is still inside the drain deadline the design promises, **stop and report**: that is a production change this pass does not authorize.
2. **zsh in every shell test (blocking; owner, 2026-12-07: the Macs use zsh).** The reference desktop terminal starts `$SHELL -l` (zsh on the Macs) and sends one SIGHUP. Add zsh, started as a login shell, to the shell matrix of every Close test: drain under load, the HUP and TERM phases, background jobs in their own groups, and the no-orphan sweep. Skip with a clear message only where zsh is absent. Say which cases exist on Linux and which need the lead's macOS run.
3. **Lead-run list.** Name the exact commands the lead runs on the Alpha (real enumeration, `-race`, the loaded runs), so the lead can qualify both shells on both systems.

Report the rates over 10 runs per shell, idle and under 8 CPU burners you start and stop by exact pid. Report to `.tmp/lane-w/report-t2c-l.md`.

**T2c-l stop 1, lead resolution (2026-12-07).** Item 1 is answered and accepted: the logs show HUP at once, TERM at a quarter and KILL at half of CloseTimeout, as `term.go` designs. dash lost its marker because the fixture's delayed 1 MiB write cannot finish through macOS's paced PTY reads before the scheduled KILL. The 64 KiB writer (still above the PTY queue) is the fixture fix; keep it. The stop on the foreground test was caused by the builder's own edit, which removed the fake enumerator seam that forces the foreground fallback. Resume:
- restore that seam exactly as it was at the base, and keep the file-based PID handoff (job-control notices may share the PTY);
- for zsh, if its foreground setup still differs, start it with the options that keep job control on and its notices off the PID path, and say which; never weaken what the test proves (the foreground group is signalled and reaped);
- then finish item 2 across every Close test, the mutation checks (the disabled drain must still fail), the 10-run idle and loaded rates per shell, and item 3's lead-run list.

### Pass T2b-m · split Kill and split single-use credentials fail every run; the seam matrix widened (lead, 2026-12-07)

Branch `t3/t2b-gate`, base T2b-l as committed (517aa85). Tests only. Evidence: `.tmp/lane-g/evidence-t2b-m/`, holding `agy-60.md` (Echo review 60 of T2b-i to T2b-l: FAIL on F1 and F2; vet, full suite, -race x5, -count=500, loaded runs and three builds all pass) and `crosscheck-t2b-l.json` (no blocking; XC60-1, -2, -T1, -T2 minor). Production is correct. Each item is a test that does not yet fail reliably on a behaviour-changing mutant, under the owner's T2b-k standard.

1. **A split Kill fails a test every run (blocking; review 60 F1).** The mutant: phase 1 sets `killed`, drops the bootstrap and collects the ids in one `with`; phase 2 ends them in a second `with` (inline and through a package helper). A Rotate between the phases leaves a live session after Kill returns. Today it fails plain `go test` about 2 times in 30 (only `-race` catches it, and Linux without cgo cannot run `-race`). Make it fail 10 of 10 under plain `go test`, idle and loaded. Prefer a deterministic order through an existing seam (the audit writer, Now, Random or AfterFunc), with a ready barrier, as T2b-l item 1 asked.
2. **A split UseTicket and a split UseBootstrap fail every run (blocking; review 60 F2).** The mutants are in the review (check and consume in two `with` calls). Today they fail plain `go test` 5 and 7 times in 10, because `TestContendedCredentialsHaveOneWinner` closes `start` without a ready barrier. Make each fail 10 of 10 under plain `go test`, idle and loaded, without weakening what the test proves (exactly one winner).
3. **The seam-panic matrix covers every wrapper that ends a session (minor; review 60 F3, XC60-1, XC60-T2).** Add the lazy-expiry paths (Allowed, Touch, Get, MintTicket, UseTicket) and the session timer callback. Removing `defer` from `ended.finish()` or `s.snapshot(&ended)` in any of them must fail a test. The cross-check's `TestXC60LazyExpiryAuditPanic` (in its scratch tree) shows one shape; write your own.
4. **Reliability on one CPU (minor; XC60-T1).** Every split-mutant test in items 1, 2 and T2b-l item 1 also fails 10 of 10 at `GOMAXPROCS=1`, or the report says why that is impossible for a given test.
5. **Known limit, recorded, no change (XC60-2).** A seam panic part way through a multi-session Kill or RevokeDevice leaves the unreached sessions live until the operation is run again; every deleted session is notified exactly once, and a killed table still refuses Create. Note it in the report.

Report the failure rate of every mutant over 10 plain runs, idle and under 8 CPU burners you start and stop by exact pid. Run the session package `-count=200`; your 120 s command limit means the lead runs the long gates if they do not fit. Report to `.tmp/lane-g/report-t2b-m.md`.

### Pass T2c-j · the changing-group test survives a recycled group; the drain failure explained (lead, 2026-12-07)

Branch `t3/t2c-pty`, base T2c-i as committed (39a79b1). Same files as T2c. Evidence: `.tmp/lane-w/evidence-t2c-i/leadrun-d1.log`, the lead's real-process run of T2c-i on macOS under heavy load. Tests only, unless item 2 proves a production cause.

The lead's run passed the new parallel test: 10 lanes × 40 trials, no same-group survivors. But `TestLeadRunCloseGroupHopperTwentyTimes` failed 3 of 20 runs in both race runs. Close behaved as designed for a changing-group hopper: it hit the deadline, and the survivors were measured, which the owner accepts. The failures come from the test's own cleanup: "cleanup group kill: operation not permitted". A group found by a fresh session scan died, and its id was reused by a process the test may not signal, before the kill.

1. **The test cleanup treats that race as an observation (blocking, tests).**
   - In the cleanup loop, `EPERM` from killing a group that a fresh scan just found is logged and counted. It is not an error. The loop keeps rescanning until 50 quiet scans, as now.
   - Any other error, or a loop that never reaches quiet, still fails.
   - Never widen what is signalled. Only groups from the current fresh scan, as now.
   - Do the same in every lead-run test's cleanup that kills scanned groups.
   - Add a seam test showing that `EPERM` after a fresh scan is tolerated, and that `EINVAL`, say, is not.
2. **The concurrent drain-test failure in your report (blocking, investigate).** Reproduce it (`TestCloseDrainsBeforeMasterClose` under parallel load and `-race`), find the cause, and fix it, RED first. If the cause is in production code, answer the six questions. If it is test-only, say so with the evidence.
3. **Production note, for the report only.** Close has the same short window between a fresh scan and its signal. Under the owner's best-effort decision this is accepted. State in the report how Close treats `EPERM` there today, and confirm that it never retries a signal to a group id that a fresh scan no longer lists.

Report to `.tmp/lane-w/report-t2c-j.md`.


### Pass T2c-k · the lead's real-process run fails under load (lead, 2026-12-07)

Branch `t3/t2c-pty`, base T2c-j as committed (921ad47). Evidence: `.tmp/lane-w/evidence-t2c-k/` holds the lead's run: `w-leadrun.log` (summary), `go-w-d1.log` (race run 1: all 116 pass) and `go-w-d2.log` (race run 2: FAIL). The machine was busy with other builders during run 2.

1. **`TestCloseDrainsUnderParallelLoad` dash fails 10 of 10 in run 2 (blocking).** Every dash case reports `child could not finish its shutdown output: "" ... drained: no such file or directory; Wait: signal: killed`, while sh and bash pass and run 1 passed. T2c-j's fixture change (the trap ignores TERM before forking its writer) passed 240/240 in your sandbox. Find the real cause from the log and the code, and reproduce it under load (8 CPU burners you start and stop by exact pid, -race, the full parallel lane count). If the cause is the fixture, fix the fixture. If production Close kills the shell before the drain deadline the design promises, **stop and report**: that is a production change this pass does not authorize.
2. **`TestLeadRunCloseParallelSameGroupLeaderDiesOnHUP` cleanup fails under load (blocking).** Subtests report `hopper cleanup did not confirm 50 empty scans` (phases_leadrun_test.go:113 and :117) while Close itself returned nil with no live member in 50 later scans. This is the test's own cleanup. Explain why its 50-scan confirmation misses its budget under load, and make it reliable without weakening what it proves (the session's group is gone). This test needs real process enumeration, which your sandbox refuses: write the change, run what you can, and mark it lead-run.
3. **Reliability evidence.** Run the term package with -race under 8 CPU burners at least 10 times (the sandbox-safe tests), and report counts.

Tests only unless item 1 stops. Report to `.tmp/lane-w/report-t2c-k.md`.
### Pass T2b-l · a split device revoke fails a test; OnEnd survives a seam panic (lead, 2026-12-07)

Branch `t3/t2b-gate`, base T2b-k as committed (8307d5d). Same files as T2b-i. Evidence: `.tmp/lane-g/evidence-t2b-k/`, holding `agy-53.md` and `crosscheck-t2b-k.json`. The cross-check found base and HEAD behaviour identical over 400 seeds × 220 random operations, so production is correct. Tests only, under the owner's T2b-k standard.

1. **A RevokeDevice split into two locked phases fails a test (blocking; review 53 F2, XC54-1).**
   - The mutant: collect the device's ids in one `with`, then end them in a second `with`.
   - A Rotate between the two phases leaves a revoked device's session alive after RevokeDevice returns.
   - Today it survives the whole suite (the cross-check's stress repro fails it only 5 times in 10).
   - Write a test that fails on it **every time**. Prefer a deterministic interleaving through an existing seam: pause inside Rotate's `with` so it is certain to run between the two phases. Use bounded stress only if no seam can force the order, and then report a 10 out of 10 failure rate. Also cover the inline variant and the variant through a package helper.
2. **OnEnd is delivered even when a seam panics (minor; XC54-1, first finding).**
   - Make the audit writer, the random source and AfterFunc each panic, in turn, during Kill, Revoke, RevokeDevice and Rotate.
   - The test recovers, then asserts three things: the lock is released (the next call returns), the session is refused, and OnEnd ran exactly once.
   - It must fail on the cross-check's mutant: `finish` called without `defer`.
3. **Review 53's minors (F3 to F5).**
   - F3: the rule's two static gaps, timer bypass and goroutines in state methods. Add them only if they stay small; otherwise give each a behaviour test.
   - F4: `TestRevocationBarrierForFrameCalls` gets coordinated rounds.
   - F5: give `TestGetTouchOverlap` a timeout with headroom under load.

Run the session package `-count=200`, and `-race -count=20` under load. Report to `.tmp/lane-g/report-t2b-l.md`. Its review goes to the Echo, which has Go; the Bravo lanes have none.

**T2b-l stop 1, lead resolution (2026-12-07).** The builder's RED test is a real defect on the base. `endLocked` deletes the session, stops its timer and writes the SessionEnded audit before it queues the id in `ended.ids`. A panic in the audit writer (or in the timer's `Stop`) therefore loses OnEnd, although the session is gone. The brief's own contract in item 2 (OnEnd exactly once) is the approved behaviour, so this pass now includes one production change:
- In `endLocked`, append the id to `ended.ids` directly after `delete(s.sessions, id)`, before the ticket drop, `timer.Stop` and the audit record. Nothing else in production changes.
- Keep the builder's `seam_panic_test.go` as the RED test for it (it failed 4 of 4 on the base for the reason the report gives). Add a timer-`Stop` panic case.
- Item 2's seam matrix is corrected to the seams each operation reaches. The audit writer and the timer's `Stop`: Kill, Revoke, RevokeDevice and Rotate; assert the lock is released, the ended session is refused and OnEnd ran exactly once. The random source: Rotate only, which reads it before ending anything; assert the lock is released, the old session is still valid and OnEnd did not run. AfterFunc: Rotate only, which arms the new session after ending the old one; assert the lock is released, the old session is refused and OnEnd ran exactly once.
- Known limit, not fixed here: a panic in AfterFunc or in the SessionRotated audit leaves the new session in the table without its id reaching the caller. Kill and RevokeDevice still end it. Record it in the report.
- The "finish without defer" mutant must still fail the test. Then continue with items 1 and 3 and the full verification as written.

## Terminal restart (owner, 2026-12-07: "begin the terminal work with our codex builders and queue in the reviews")

Builders run on the Charlie, which has Go 1.27.4 at `$HOME/sdk/go1.27.4/bin/go` (the Bravo has no Go). Call that binary by its absolute path, because HOME is redirected under `.tmp/<lane>/` for every Go command (§5). Linux has no cgo, so `-race` is not available there; say so in the report. If the sandbox blocks loopback sockets or `/dev/ptmx`, packages that need them (`gate`, `wsterm`, `pty`, `term`) may fail for that reason alone. Report it as a sandbox limit and do not work around it; the lead reruns the full suite outside the sandbox. Your own package must pass inside the sandbox.

### Pass T2b-n · a Kill split the other way fails every run (lane G; full security bar; tests only)

Branch `t3/t2b-n` from main. Files: `terminal/gateway/internal/session/*_test.go` only. Change no production code; if a test shows a real defect, stop and report.

1. **XC64-1 (blocking).** The mutant: Kill as two `with` calls in the other order from T2b-m item 1. Phase 1 ends every session under a deferred snapshot. Phase 2 sets `killed`, drops the bootstrap and records the KillSwitch audit. A Create, NewBootstrap or Rotate that runs between the phases leaves a live session or a usable bootstrap code after Kill returns. Today this survives every `GOMAXPROCS=1` run and about 1.5 % of loaded runs. Make it fail 10 of 10 under plain `go test`, idle and loaded:
   - Prefer a deterministic order through an existing seam (the audit writer, Now, Random or AfterFunc) that pauses Kill between ending the sessions and setting the flag.
   - Or use contenders that keep issuing (Create, NewBootstrap, Rotate) until the table refuses them, then assert that nothing they made is still live.
   - Keep what the existing Kill tests prove.
2. **Also kill, with the same test or a sibling:** the same split for RevokeDevice (end, then a separate step), if one exists in the code's shape.
3. **Known limit, no work:** `GOMAXPROCS=1` survivors of other call-free split-lock mutants (review 66 F1, Go's mutex fast path). Note which of your new tests also fail at `GOMAXPROCS=1`.

Report each mutant's failure rate over 10 plain runs, idle and under 8 CPU burners that you start and stop by exact pid. Run the session package with `-count=50`. Report to `.tmp/lane-g/report-t2b-n.md`.

### Pass T2b-o · the bootstrap half of the Kill test proves something (lane G; full bar; tests only)

Base T2b-n as committed (`5c2ce99`). Files: `terminal/gateway/internal/session/kill_issuance_test.go` only. Review 105 (FAIL, F1):
- `TestKillStopsContinuousIssuance/Create` kills every split-Kill mutant, 10 of 10 in every mode.
- The `NewBootstrap` subtest uses `issuers = 1` and catches 0 of 90: the mutants `XC64-1-drop-in-phase1`, `XC64-1-bootstrap-only` (phase 1 drops the bootstrap; phase 2 sets `killed` and ends sessions) and `Split-NewBootstrap-clean`. With a single issuer, no waiter is queued during Kill's first phase, so the mutex fast path hands phase 2 the lock.

1. **Use 8 issuers for `NewBootstrap`,** as for `Create`. After Kill, check only each issuer's newest code (`chain[len(chain)-1]`): at most 8 calls, under `BootstrapAttempts: 10`, so the lockout cannot hide a surviving code.
2. **Each of those three mutants must fail 10 of 10** plain runs: idle, under 8 CPU burners (started and stopped by exact pid), and at `GOMAXPROCS=1`. Every T2b-n mutant must still fail.
3. **Keep every existing assertion,** and keep the package's time within 10 % of T2b-n.

Report to `.tmp/lane-g/report-t2b-o.md`.

### Pass T2d · the passkey verifier (new lane GD; full security bar)

Branch `t3/t2d-webauthn` from main, worktree `.worktrees/lane-gd`. Files: new only, `terminal/gateway/internal/webauthn/…` and its `_test.go` files. Standard library only. This package is pure: no state, no network, no files, no clock. It is used by the T2e pairing pass and by the wiring pass. Reference (read-only, never copy): `.tmp/lane-gd/reference/webauthn.mjs`, the E25 experiment verifier, whose rule set passed a 75-case matrix and an independent Python and Go cross-check. Design rules: D30, D34 and rule 2 in `terminal/docs/`.

**API.**
- `Config{RPID, Origin string}`, validated by `NewVerifier(Config) (*Verifier, error)`:
  - RPID is a lowercase host name;
  - Origin is exactly `https://` + RPID, with an optional explicit port;
  - anything else is refused.
- `(*Verifier).VerifyRegistration(challenge, clientDataJSON, attestationObject []byte) (Credential, error)`
- `(*Verifier).VerifyAssertion(challenge []byte, stored Credential, credentialID, clientDataJSON, authenticatorData, signature []byte) (Assertion, error)`
- `Credential{ID []byte; PublicKey *ecdsa.PublicKey; SignCount uint32; BackupEligible, BackedUp bool}`
- `Assertion{SignCount uint32; BackedUp bool}`
- Errors are values of one exported type that carries a reason code per rule, for metadata-only audit. An error never contains input bytes.

**Rules (each must fail a test if dropped).**
1. **clientDataJSON:**
   - at most 4 KiB, valid UTF-8, one JSON object, with duplicate keys refused at any depth;
   - `type` is exactly `webauthn.create` for registration and `webauthn.get` for assertion;
   - `challenge` is base64url without padding and decodes to exactly the expected bytes, compared in constant time;
   - `origin` equals the configured Origin byte for byte (no normalisation: case, trailing slash, default port and `:0443` all differ);
   - `crossOrigin` is absent or false, `topOrigin` is absent, and `tokenBinding.status` `present` is refused;
   - other fields are ignored.
2. **authenticatorData:**
   - at least 37 bytes, and `rpIdHash` equals SHA-256(RPID);
   - UP and UV are both set (every ceremony is a step-up);
   - BS without BE is refused;
   - ED (extensions) is refused;
   - AT is required for registration and refused for assertion;
   - no trailing bytes.
3. **attestationObject:**
   - a CBOR map with exactly `fmt`, `attStmt` and `authData`;
   - `fmt` is `none` with an empty `attStmt`.
4. **The credential:**
   - the credential ID is 16 to 1023 bytes;
   - the COSE key is a map with exactly `1:2`, `3:-7`, `-1:1`, `-2` (32 bytes) and `-3` (32 bytes), and the point is on P-256;
   - ES256 only.
5. **CBOR:** a strict subset decoder.
   - Definite lengths only, shortest-form integers, and canonical key order.
   - No duplicate keys, no tags, no floats or simple values, and no trailing bytes.
   - Depth at most 4, at most 32 items per container, and an attestationObject of at most 8 KiB.
   - Each limit is refused one past it and accepted at it.
6. **The signature:**
   - strict DER ECDSA over `authenticatorData || SHA-256(clientDataJSON)` with the stored key;
   - the credential ID must equal the stored ID;
   - high-S is accepted (WebAuthn has no low-S rule; the single-use challenge is the replay protection), so document it.
7. **The sign count:**
   - if the stored and new counts are both 0, accept (synced passkeys);
   - otherwise the new count must be greater than the stored one, or the assertion is refused as a possible clone.

**Tests (RED first).**
- A synthetic P-256 authenticator in test code builds clientData, authData and the CBOR. Use a fixed-seed generator: no real passkey, no network.
- A refusal matrix with at least one case per rule and per boundary.
- A valid registration and a valid assertion, round-trip.
- Go fuzz targets for the CBOR decoder and for both Verify functions. Seed corpora run in plain `go test`; a short `-fuzz` run of at least 60 s each is reported, not committed.
- Run your own condition sweep on every check: drop it, negate it, flip each boundary. List every mutant as killed or equivalent with a reason.

**Known limit, recorded:** the strict canonical-CBOR, exact-COSE and ED rules have not yet been tried against a real Apple passkey (E25's browser legs need T1). Write that in the package doc. Before it ships, the lead runs a real Safari registration and assertion on the HTTPS origin.

Report to `.tmp/lane-gd/report-t2d.md`.

### Pass T2d-b · review 106's gaps in the passkey verifier (lane GD2; full bar)

Base T2d (`t3/t2d-webauthn`, rebased on main). Files: `terminal/gateway/internal/webauthn/…` only. Review 106 found the verifier correct as written, but named checks can break without any test failing. Production changes are allowed only for items 6 to 8 (RED first, six questions).

**Tests that must fail on the named mutants (blocking):**
1. **F1 and F11.** Map values and map keys nested past depth 4 are refused, and depth 4 is accepted. This kills dropping `+ 1` on map-value recursion (CB17) and on map keys (CB16_key).
2. **F2.** `VerifyAssertion` with a stored key of X nil and Y set, and of X set and Y nil: each is refused without a panic. This kills dropping either nil guard (A09, A10).
3. **F3.** A non-zero point off P-256 is refused in registration and in assertion, and (0,0) is refused in registration. This kills weakening the on-curve check (R41b, A11b).
4. **F4.** The challenge comparison must use `subtle.ConstantTimeCompare` and nothing else: no `bytes.Equal`, `==` or early length check on the decoded challenge before it. Replace the "the call appears somewhere" test with one that fails on CL21 and CL21b. A test seam is fine if a structural test cannot do it.
5. **F5.** Registration with flags BE=1, BS=0 returns BackupEligible true and BackedUp false. This kills the swapped bitmasks (R50).

**Production tightening (each with a test that fails today):**

6. **F6.** `NewVerifier` refuses a port with a leading zero, and a port of 0.
7. **F7.** `NewVerifier` refuses an RP ID that is an IP literal in any form (dotted, shortened like `127.1`, octal, hex, all numeric) and any all-numeric label set. RP IDs are DNS names only.
8. **F8 and F10a.**
   - An expected challenge shorter than 16 bytes is refused before anything is compared.
   - `tokenBinding` must be absent or an object whose `status` is exactly `supported` or `not-supported`; anything else is refused.

**Tests only, minor:**

9. **F9:** invalid UTF-8 inside a JSON string field is refused.
10. **F10b:** a test that fails if `UseNumber` is dropped.

Re-apply every mutant review 106 names (CB16_key, CB17, A09, A10, R41b, A11b, CL21, CL21b, R50, CL08b) on scratch copies, and list each as killed. Report to `.tmp/lane-gd2/report-t2d-b.md`.

### Pass T2d-c · one RP ID rule and a recording seam for the challenge compare (lane GD2; full bar)

Base T2d-b as committed (`95860ec`). Files: `terminal/gateway/internal/webauthn/…` only. Review 111 failed T2d-b on two classes of finding. Rather than patching case by case, replace both mechanisms. Review 111's scripts are in `.tmp/lane-gd2/evidence/review-111/`; replay every mutant in them.

1. **The RP ID rule (F2, F3, F4, F7; production, RED first).** `NewVerifier` accepts an RP ID only if it is a DNS name of this exact form, and refuses everything else:
   - total length at most 253, and at least two labels;
   - every label matches `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?`;
   - the last label starts with a letter: `[a-z]([a-z0-9-]{0,61}[a-z0-9])?`.

   This one rule refuses every IPv4 form browsers accept: all-numeric labels, `0x`, `0x7f`, `127.0x.1`, octal and short forms, and numeric or hex final labels. It still accepts real names such as `alpha.example.test`. Delete the old numeric and hex filter.

   Tests:
   - review 111's examples;
   - `0x` in every label position;
   - a single label (refused);
   - a final label that is numeric, or `0x`-prefixed;
   - a 63-character label (accepted) and a 64-character one (refused);
   - 253 characters (accepted) and 254 (refused);
   - leading and trailing hyphens;
   - a non-hex `0x` label such as `0xgoal` in a middle position (accepted).
2. **The challenge compare goes through a seam (F1, F8).**
   - The decoded challenge is compared through one package-level function variable, `challengeEqual = func(a, b []byte) bool { return subtle.ConstantTimeCompare(a, b) == 1 }`.
   - `clientData` must use the expected challenge only in that call. Test this with a recording replacement: it is called exactly once with (decoded, expected), and its result alone decides acceptance.
   - Keep a small structural test asserting that `challengeEqual`'s default body calls `crypto/subtle.ConstantTimeCompare`, with the import path resolved.
   - Delete the old whole-file AST test.
   - Review 111's bypasses must fail: comparing `encoded`, `challenge` or `EncodeToString(decoded)` by any other means.
3. **tokenBinding keys (F5).** Only `status` and an optional string `id` are allowed. An extra key, or an `id` that is not a string, is refused.
4. **F6.** Test that the challenge-length guard fails first, before the size and UTF-8 checks, using an oversized body and an invalid-UTF-8 body with a short challenge.

Report to `.tmp/lane-gd2/report-t2d-c.md`.

### Pass T2d-d · the final-label boundary (lane GD2; full bar; tests only)

Base T2d-c as committed (`4778ed4`). Files: `terminal/gateway/internal/webauthn/*_test.go` only. Review 116 found the code correct; its scripts are in `.tmp/lane-gd2/evidence/review-116/`.
1. **F1 (blocking).** A multi-label RP ID whose final label starts with each digit `0` to `9` is refused, for example `a.6`, `a.7x` and `127.0.0.9`, and a final label starting with `a` is accepted. Every mutant review 116 lists for `verifier.go:37` must fail.
2. **F3.** Also test:
   - a 64-character middle label (refused);
   - non-ASCII and IDNA forms such as `xn--` (accepted only when ASCII and valid by the rule) and `é.example` (refused).
3. **F2** (deliberate obfuscation) stays a minor note: no work.

Report to `.tmp/lane-gd2/report-t2d-d.md`.

### Pass T2d-e · an exhaustive differential test of the RP ID rule (lane GD2; full bar; tests only)

Base T2d-d as committed (`24d2ad0`). Files: `terminal/gateway/internal/webauthn/*_test.go` only. Review 118 found two more single-operator survivors in the RP ID character check (F1: `ch == '-'` loosened to `ch <= '-'`; F2: the character loop skipped on the final label), and two minor ones. Close the whole class at once. Review 118's scripts are in `.tmp/lane-gd2/evidence/review-118/`.

1. **A reference rule in the test.** Write the rule independently of `verifier.go`:
   - Use `regexp` with the brief's grammar: labels `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?`, a final label `[a-z]([a-z0-9-]{0,61}[a-z0-9])?`, at least two labels, total length at most 253.
   - Use it only as the oracle.
2. **An exhaustive differential test.**
   - For every byte value 0 to 255, place the byte:
     - in each label position: first, middle and final, in a three-label name;
     - at each character position: first, inner and last character of that label.
   - Assert that `NewVerifier` (with a matching Origin) accepts exactly when the oracle does.
   - Add whole-name cases: a leading or trailing dot, empty labels (`a..b`), leading or trailing whitespace, uppercase, `_`, and a two-label name with `_` in each label.
   - Add length cases where several sizes are tried together, so no `==` edit survives: names of 252, 253, 254 and 255 characters, and labels of 62, 63, 64 and 65 characters, each in first, middle and final position.
3. **The mutants.**
   - Replay every mutant in review 118's scripts.
   - Then run every single-token operator change in `NewVerifier`'s RP ID code (`==`, `!=`, `<`, `<=`, `>`, `>=` swapped, constants plus or minus one, each boolean operand dropped, `continue` inserted per label position).
   - Each must fail the differential test, or be listed as equivalent with a reason.

Report to `.tmp/lane-gd2/report-t2d-e.md`.

### Pass T2e · devices, challenges, enrollment, step-up and revocation (lane GD; full security bar; stacked on T2d)

Branch `t3/t2e-devices`, stacked on `t3/t2d-webauthn` (T2d at `4cc49a3`, in review). Files: new only, `terminal/gateway/internal/device/…` and its `_test.go` files. It may import `internal/session`, `internal/audit` and `internal/webauthn`; it changes none of them. If it needs a change there, stop and report. Standard library only. No files, no network: state lives in memory, and a later wiring pass persists it. Design rules: D7r, D30, D34, D59 and rule 2 in `terminal/docs/`; §7.6 of the private design is summarised here.

**State.** A `Registry`, safe for concurrent use. All state sits under one lock, as in `internal/session`. Callbacks and audit writes that can block run outside the lock; any that cannot are documented.
- **Devices.** A server-minted 128-bit ID, a label (1 to 40 characters from `[A-Za-z0-9 ._-]`), created time, passkey credentials (`webauthn.Credential`, at most 4), device keys (P-256 public keys, at most 2) and a revoked flag. A revoked device can never act again, and its ID is never reused.
- **Challenges.** 32 bytes from the injected random source, valid for 2 minutes and single-use. Each is bound to one ceremony (`register`, `assert` or `devicekey`) and to one session or one grant. At most 4 are outstanding per session or grant; one more fails closed. Expired ones are removed.

**Operations (each a test-first behaviour).**
1. **First enrollment.**
   - The caller passes a bootstrap code. The registry calls `session.UseBootstrap`, which keeps its single use, expiry and lockout. Success yields an enrollment grant: single-use, valid 10 minutes.
   - With that grant, one passkey registration (`webauthn.VerifyRegistration` against a challenge bound to the grant) creates the first device and a session for it (`session.Create`).
   - Refused while the kill switch is on, and refused after the grant is used or expires.
2. **Step-up.**
   - An assertion from the session's own device, against a challenge bound to that session, verifies with `webauthn.VerifyAssertion` and stores the new sign count.
   - It then rotates the session (`session.Rotate` with the step-up reason) and records the step-up time.
   - `StepUpFresh(sessionID, within)` reports freshness. "Open shell" will use 5 minutes.
   - A credential of another device, a revoked device, an ended session, a challenge of another session or ceremony, a reused or expired challenge, and a killed table are all refused.
3. **Device keys (D59).** The iOS app holds a Secure Enclave P-256 key unlocked by the device's biometric.
   - Message format v1, which the lead set: the UTF-8 bytes of `lab-term-devicekey-v1` LF ceremony LF origin LF base64url-unpadded(challenge). The ceremony is `register` or `assert`, and the origin is the configured terminal origin, exact.
   - The signature is ECDSA P-256 with SHA-256 in strict DER. The public key is uncompressed SEC1, 65 bytes, and must be on the curve.
   - Registering a device key needs a fresh step-up on that same device's session (within 5 minutes) plus a signature over a `devicekey` challenge.
   - A device-key assertion is a step-up exactly like a passkey assertion, with the same refusals.
4. **Revocation (D7r).**
   - A device may always revoke itself.
   - Revoking another device needs a step-up on the acting session within the last 2 minutes.
   - Revoking ends all of the device's sessions (`session.RevokeDevice`), drops its outstanding challenges and grants, and from then on refuses its credentials and keys.
   - The kill switch (`session.Kill`) overrides everything: while it is on, every registry operation fails closed.
   - `Reset()`, the local re-bootstrap, removes every device.
5. **Audit (metadata only, rule 5).** Device enrolled, step-up ok or refused (with the webauthn reason code), device key added, device revoked (self or other) and reset. Only shortened tags of the IDs are recorded, never a challenge, a key or input bytes.

**Tests (RED first).**
- A synthetic authenticator and a synthetic Secure Enclave key, both from fixed seeds.
- A fake clock and fake random source, as in `internal/session`.
- Every refusal above, each boundary (2 minutes, 5 minutes, 10 minutes, the caps) at the limit and one past it.
- Concurrency:
  - one winner for a contended grant or challenge, under plain `go test`, 10 out of 10;
  - revoke against a concurrent step-up of the same device, where the device must never end up live.
- A lock-structure test in the style of `internal/session`.
- Your own condition sweep, reported as for T2d.

Report to `.tmp/lane-gd/report-t2e.md`.

**T2e stop 1 resolution (lead, 2026-12-07).** The builder stopped correctly. `internal/session` has no way to read the kill state, and `internal/audit` has no device events. The T2d commit on this branch is `1bdfb9e` (the same change as `4cc49a3`, cherry-picked onto main). Both contracts are settled here, and `internal/session` stays unchanged:
1. **The Registry is the kill switch's entry point.**
   - `Registry.Kill()` sets the registry's own killed flag under the registry lock and drops every grant and challenge. It then releases the lock and calls `session.Kill()`.
   - `Registry.ClearKill()` calls `session.ClearKill()` first, then clears the flag.
   - Every registry operation checks the flag under the registry lock and keeps holding that lock through its session calls. A Kill therefore either happens before the operation, which is refused, or after it completes, which ends what it made. Both windows between the two flags fail closed.
   - Lock order is always registry, then session, never the reverse.
   - Document that the wiring pass calls only `Registry.Kill` and `ClearKill`, and that `session.OnEnd` callbacks must never call the Registry. They run while the registry lock may be held.
   - Tests:
     - Kill racing every grant-bound and session-bound operation: one winner and nothing live afterwards, 10 of 10 plain runs.
     - The builder's own case: a grant consumed before any session exists, then Kill, then a registration challenge requested with that grant, which is refused.
     - ClearKill does not revive dropped grants or challenges.
2. **Audit is extended, not forked.**
   - T2e may make additive changes to `internal/audit`:
     - new Kinds for device enrolled, step-up ok, step-up refused, device key added, device revoked (self or other) and registry reset;
     - a closed set of Reasons, one per `webauthn` reason code plus the registry's own refusals.
   - Existing Kinds, Reasons, output and tests stay as they are. Each new value has a test that it is written as its name.
   - The existing rule that no secret can be logged through the API keeps its tests, and they cover the new values.
   - No other change in `internal/audit`.

**T2e stop 2 resolution (lead, 2026-12-07).** The builder was right: the cap of 4 passkeys had no operation that adds one. Add it, mirroring device keys (item 3):
- **Add a passkey to the session's own device:**
  - needs a fresh step-up on that device's session (within 5 minutes);
  - then a registration (`webauthn.VerifyRegistration`) against a `register` challenge bound to that session.
  - Use: a second browser or the PWA on a device whose first passkey was made in Safari.
- **Refusals:**
  - a stale or missing step-up, a challenge of another session or ceremony, a reused or expired challenge;
  - a revoked device, the kill switch;
  - a credential ID already registered on any device;
  - a fifth passkey: 4 are accepted and the 5th is refused.
- **Audit:** a new additive Kind, "passkey added".
- Removing a single passkey is not part of T2e; revoking the device covers loss.

### Pass T2e-b · review 109's defects in the device registry (lane GD; full bar)

Base: T2e rebased onto T2d-b (`t3/t2e-devices`). Files: `terminal/gateway/internal/device/…`, and additive changes in `internal/audit`. Review 109 failed T2e on two real defects and several test gaps. Every production fix needs a RED test first and the six questions.

**Production fixes:**
1. **F1 (blocking).** `FinishEnrollment` must look up and validate its grant before touching any challenge.
   - An empty or unknown grant is refused at once and changes nothing.
   - In particular it must never drop challenges bound to a session. Today any caller can pass `""` and wipe every session's pending challenges.
   - Also F11: no challenge is burned on an invalid grant.
2. **F7 (blocking).**
   - A device key already registered on any device is refused, whether that device is active or revoked, exactly as `AddPasskey` does for credentials. Revocation means that key is refused from then on, everywhere.
   - Test that a revoked device's key, added to another device, is refused and cannot step up.
3. **F3 (blocking).**
   - Every `webauthn` reason code must map to its own `audit.Reason`, including `client_utf8`, `cbor_utf8` and every code T2d-b added.
   - Add a structural test that collects every `fail("…")` code literal in `internal/webauthn/*.go` and fails if any lacks a mapping. New codes are then caught automatically.
4. **F9 (minor).** Re-check grant expiry at the moment of use in `Challenge()` and `FinishEnrollment()`, as `take()` does for challenges.

**Tests that must fail on the named mutants:**

5. **F2.** Rename `kill_windows_test.go`: Go treats `_windows_test.go` as Windows-only, so it never ran. Confirm that its 28 subtests run on Linux and macOS, and that it kills M16 (Kill calls `Sessions.Kill` before setting the flag) and M17 (ClearKill clears the flag before `Sessions.ClearKill`).
6. **F4.** Audit of `DeviceKeyStepUp`, ok and refused, is asserted with a real audit log, killing M115.
7. **F5.** `StepUpFresh` for a session that never stepped up is false even with a huge window (`math.MaxInt64`) and with a clock near the zero time, killing M73.
8. **F6.**
   - A structural test: each Registry method takes the registry lock once for its whole check-then-act, and never in two separate sections.
   - Deterministic seams for each named split, every one failing 10 of 10 plain runs, idle and loaded: M108, M110, M111f, M112f, M113f, M131f, M132, M135, M136, M137 and M163.
   - Use the existing pause seams (Now, Random, the audit writer) with ready barriers, not timing.
9. **F8.**
   - Audit writes happen outside the registry lock in every audited method (StepUp, DeviceKeyStepUp, AddPasskey, AddDeviceKey, Revoke, Reset, FinishEnrollment). Assert this with a blocking audit writer.
   - Every audited event carries its session and device tags. Assert their presence, not "if present", killing M116 to M119, M129, M130 and M149 to M152.
10. **F10 (minor).**
    - The token retry: one collision followed by a fresh value succeeds (M31).
    - `cloneDevice` copies DeviceKeys, so a caller cannot mutate registry state through a returned device (M140).

Re-apply every mutant review 109 names on scratch copies, and list each as killed. Run a sweep of your own on the changed code. Report to `.tmp/lane-gd/report-t2e-b.md`.

### Pass T2e-c · the registry's state is reachable only under its lock (lane GD; full bar; same pattern as T2b-i)

Base: T2e-b, rebased onto T2d-c (`t3/t2e-devices`). Files: `terminal/gateway/internal/device/…` only. Review 114 found no defect in behaviour, but two more lock-split test gaps (F1, F2) after three rounds. Instead of more interleaving tests, use the structure that closed the same loop in `internal/session` (T2b-i, owner-approved there): splitting becomes impossible by construction, and one small structural test enforces it. Review 114's scripts are in `.tmp/lane-gd/evidence/review-114/`; replay them.

1. **One state type, reachable only through `with`.**
   - All mutable registry state lives in one unexported struct, held behind the mutex. It is reachable only as the argument of `r.with(func(s *regState) …)`, mirroring `session.Table.with`.
   - Nothing else holds a pointer to it, returns it, or stores it outside the call.
2. **One `with` per operation.**
   - Every exported Registry method (except `Kill` and `ClearKill`) calls `r.with` exactly once, not in a loop and not conditionally twice. The whole check-then-act, including the calls into `internal/session` that belong to it, happens inside that one call.
   - `Kill` and `ClearKill` keep the two-step order from T2e stop 1 resolution, which is documented there as the one exception.
   - Audit writes and callbacks happen after `with` returns, from values the closure returned.
   - No closure passed to `with` calls `r.with` again, calls another exported Registry method, or starts a goroutine.
3. **The structural test** (small; replaces `atomic_structure_test.go` and `seam_lock_test.go`) parses the package and fails if any of these hold:
   - the state type is used outside a `with` closure, or outside a function that takes it as a parameter and is only called from inside one;
   - an exported method has zero or more than one `with` call, apart from `Kill` and `ClearKill`;
   - a `with` call sits inside a loop or a closure;
   - the state escapes through a return or a store;
   - a closure calls an exported method or `r.with`.

   Guard the unnamed-receiver panic (F3), and do not hardcode helper names: classify helpers by whether they take the state type.
4. **Behaviour stays exactly as T2e-b.** Every existing behaviour test passes unchanged.
5. **Minor:**
   - F4: an audit write on an early refusal is still outside the lock; covered by rule 2 and asserted once with a blocking writer.
   - F5: a single-collision retry test for `Challenge()`.
   - F6: grants already used, or expired and swept, are covered as well as unknown ones; a direct `Error{Code: …}` literal is also caught by the reason-code test.

Every split-lock mutant in review 114's scripts must now fail the structural test, or be impossible to write. List each. Run your own sweep. Report to `.tmp/lane-gd/report-t2e-c.md`.

### Pass T2e-d · review 120: ruling on obfuscation, and the plausible structural gaps (lane GD; full bar; tests only)

Base T2e-c as committed (`c5e5bd0`). Files: `terminal/gateway/internal/device/*_test.go` only. Review 120 found the registry's behaviour correct. Every blocking finding is a way to defeat the structural test with contorted Go. Its scripts are in `.tmp/lane-gd/evidence/review-120/`.

**Lead ruling (AGENTS.md §9: a survivor reached only by deliberate obfuscation is a minor note).** These constructs count as deliberate obfuscation for this package. Survivors reached only through them are minor notes and do not block:
- a method value or function variable bound to `r.with`, an exported method or an audit writer, then called;
- `goto`-based loops;
- channels, or closures created inside `with` and called after it returns, used to carry a session call or a state reference out of the borrow;
- taking the address of a state field to keep it after the borrow.

Ordinary code stays blocking. That means a second direct `r.with` call, a `with` in a `for` loop or an `if`/`else`, a direct exported-method call or audit write inside the closure, a returned or stored state pointer, a goroutine, and the items below.

1. **F4.** An embedded field on `Registry`, or a second mutex or any new mutable field outside `registryState`, fails the structural test. Check the field list exactly, embedded fields included.
2. **F7.** The lock helper must lock and unlock `r.mu` itself and call `fn(r.state)`. A different mutex, a value receiver on `registryState`, or a missing call fails.
3. **F5.** `DeviceKeyStepUp` with an unregistered key that shares only X with a registered one (the negated point) is refused.
4. **F6.** Value types such as `time.Time` and `session.Session` returned by copy are accepted, not flagged as references.
5. **F8.** Positional `Error{"…"}` literals are also collected by the reason-code test.

Report to `.tmp/lane-gd/report-t2e-d.md`.

### Pass T2e-e · behaviour tests guard the device registry; the rule stays small (owner decision, 2026-12-08; lane GD; full bar; tests only)

**Owner decision.** Review 123 found the registry's behaviour correct, but for the fourth round (reviews 109, 114, 120, 123) ordinary Go could still get past the code-shape test. The owner applied the T2b-k ruling to `internal/device`: "pin every security property with behaviour tests and keep a small rule". From now on, for `internal/device`, a mutant is blocking only if it changes behaviour that a test can observe: something live after Kill, a challenge, grant or bootstrap used twice, a revoked device or its sessions still allowed, a sign-count or key-uniqueness check lost under contention, the passkey cap exceeded, an audit write or session call that deadlocks or blocks other operations, or a data race seen by `-race`. A mutant that only changes the code's shape without changing any of those is a minor note. The obfuscation standard of T2e-d still applies.

Base T2e-d as committed (`c8977b1`, rebased on main). Files: `terminal/gateway/internal/device/*_test.go` only; no production change. Evidence: `.tmp/lane-gd/evidence/review-123/` (REPORT.md and its scripts `run_campaigns.py`, `run_followup.py`, `run_test_mutants.py`, `run_tm_part2.py`) and `review-120/`. Read them; write your own tests.

1. **Shrink the rule (blocking).** The registry's structural tests (`atomic_structure_test.go`, `structure_test.go`, `seam_lock_test.go`, `storage_owner_test.go`) together keep only these rules:
   - `Registry`'s field list is exactly `mu`, `state`, `config`, `verifier` (no embedded fields), and `registryState` is reached only through `r.with`;
   - `with`'s body is Lock, deferred Unlock, then the callback on `r.state`, with a pointer receiver;
   - no closure passed to `r.with` calls `r.with` or an exported `Registry` method;
   - no goroutine is started inside a `with` literal.

   Everything else goes: single-entry counts, escape typing, storage-helper and reason-code-by-shape checks beyond what item 3 needs. Aim for under 200 lines in total, and report the size. Every harmless refactor from reviews 120 and 123 must pass (extra pure helpers, unnamed or renamed receivers, a type alias for the callback, helpers taking the state type, moved methods).
2. **Behaviour tests for every security property (blocking).** Deterministic through the existing pause seams where they allow it, otherwise bounded stress tests run under `-race` (Linux: no cgo, so `-race` is a lead run on the Mac; say which tests need it). Each must fail on the matching ordinary-Go mutants of reviews 109, 114, 120 and 123, including review 123's F2 (a `*Device` escaped by a range assignment and written after `with`), F3 (a session table carried out in an array and `RevokeDevice` or `Rotate` called after `with`), F4 (an audit write inside the closure through a local `*audit.Log`) and F5 (escapes through ordinary helpers, `copy`, `maps.Copy`, receivers and conversions):
   - Kill against every operation (BeginEnrollment, Challenge, FinishEnrollment, StepUp, AddPasskey, AddDeviceKey, DeviceKeyStepUp, Revoke, Reset): nothing live, enrolled or stepped up after Kill returns.
   - Bootstrap grants, enrollment grants and challenges are single-use under contention: at most one winner over many rounds.
   - Revoke (self and other) against StepUp, DeviceKeyStepUp, StepUpFresh, AddPasskey and AddDeviceKey: nothing allowed and no session minted or rotated for the device after Revoke returns.
   - Concurrent StepUps with the same passkey: the sign-count clone check holds (the stored count never goes backwards and a replayed count is refused), and the stored passkey state is never torn.
   - Concurrent AddDeviceKey and AddPasskey: device keys stay unique across active and revoked devices; the passkey cap of 4 is never exceeded.
   - Audit writes happen after `with` returns: a blocking audit writer does not block other registry operations (watchdog). This must fail on review 123's F4.
   - Session calls stay inside the registry lock, in registry-then-session order, exactly as the T2e stop 1 resolution settles; `session.OnEnd` callbacks never call the Registry. Test that an `OnEnd` that does not call the Registry completes without deadlock (watchdog), and that a session call moved after `with` returns (review 123's F3) fails a Revoke- or Kill-race test.
   - All operations overlapping under `-race`.

   List every mutant you tried, the test that fails on it, and its failure rate over 10 runs for stress tests (8 CPU burners, started and stopped by exact pid). Name any mutant no behaviour test can catch, and say why it is harmless (shape only).
3. **Reason codes (keep).** The reason-code test still fails when a verifier error code has no audit reason. Literal forms only; review 123's F8 (constants, field assignment, parentheses) is a minor note under this ruling.
4. **Minor:** review 123's F6, F7, F9 and F10 are shape-only under this ruling. Close any that a behaviour test from item 2 catches for free; list the rest as minor.
5. **Flakes:** run the device package `-count=200`.

Report to `.tmp/lane-gd/report-t2e-e.md`.

**T2e-e stop 1 resolution (lead, 2026-12-08).** The builder was right: the brief's line "audit and session calls happen outside the lock" contradicted the T2e stop 1 resolution. The stop 1 contract stands unchanged: session calls run inside the registry lock (registry then session), `OnEnd` never calls the Registry, and only audit writes happen after `with` returns. Item 2 is corrected above. Still tests only; no production change.

### Pass T2e-f · review 124's behaviour gaps (lane GD; full bar under the owner ruling; tests only)

Base T2e-e as committed (`8349a44`, rebased on main). Files: `terminal/gateway/internal/device/*_test.go` only; no production change. Review 124 found the registry's code correct, but under the T2e-e owner ruling these ordinary-Go production mutants change observable security behaviour while every existing test still passes, 10 of 10 plain and under load. Its report is in `.tmp/lane-gd/evidence/review-124/REPORT.md`, with its campaign scripts beside it. Read the report's reproduction descriptions and write your own tests. Each new test must fail 10 of 10, plain and under 8 CPU burners you start and stop by exact pid, on its mutant, and pass 10 of 10 on HEAD.

1. **F1 (M01, M02):** BeginEnrollment with its session call (`UseBootstrap`) moved outside `with`, and a grant inserted after Kill returns. Add "bootstrap" to the Kill-waits-for-session-commit test, with the pause inside `UseBootstrap` through the session config's timer seam: no live grant after Kill returns, and nothing enrols after ClearKill.
2. **F2 (M27):** a split Kill that clears capabilities in one `with` and sets the killed flag in another. Run continuous Challenge and grant issuance from 8 goroutines while Kill runs: nothing live after Kill returns.
3. **F3 (M19):** AddDeviceKey checking the challenge in one `with` and deleting it in a second. Contend one device-key challenge between two AddDeviceKey calls with different keys: exactly one winner.
4. **F4 (M06):** FinishEnrollment verifying in one `with` and committing in a second without rechecking the killed flag. Pause between the two while Kill and ClearKill run: no device and no session from the pre-Kill grant.
5. **F5 (M14, M17):** AddPasskey and AddDeviceKey verifying outside `with`. Neither commits after Revoke or Kill has returned (check the credential count before and after, and use a fresh challenge each round, never one already burned). Add a concurrent device-key cap test: the cap of 2 holds under contention.
6. **F6 (M07, M15, M18):** uniqueness checked in one `with` and stored in a second. Contend the same passkey credential in FinishEnrollment and AddPasskey, and the same device key in AddDeviceKey, with enough goroutines and rounds that a split fails 10 of 10: at most one device ever holds it.
7. **F7 (M69):** a StepUp split between verification and the sign-count commit must fail reliably, not 2 in 10. Widen the window deterministically with the existing pause seams rather than by more rounds.
8. **F8 (M34, M40):** Revoke writing `Revoked` after `with` through an escaped pointer. Read the device's revoked state from inside the session `OnEnd` during `RevokeDevice`, as the passkey-state test does, and run two concurrent Revokes on the same target. Both mutants must fail, without depending on `-race`.
9. **F9 (M03, M25, M43):** the challenge cap of 4 holds under contention; Reset leaves no allowed session when a FinishEnrollment races it; "other revoke" joins the Kill-waits-for-session-commit test.
10. **Minors:** M1 (the rule's alias blind spots) and M3 are shape-only: list them, no work. M2 depends on the macOS `-race` run: say which of your tests exercise it.

List every mutant above with the test that kills it and its failure rate. Run the device package `-count=200`. Report to `.tmp/lane-gd/report-t2e-f.md`.

### Pass T2f · pairing codes (lane GD; full security bar; stacked on T2e)

Branch `t3/t2f-pairing` from main, where T2d and T2e to T2e-f are now merged (2026-12-08). Review rule: AGENTS.md §9 "use first, harden later" (owner, 2026-12-08). Only code defects block the merge; test gaps go on `docs/hardening-followups.md`. Build it properly anyway: RED first, with a condition sweep. Files:
- `terminal/gateway/internal/device/…` and its tests;
- additive Kinds and Reasons in `internal/audit`, as in T2e stop 1.

`internal/session` and `internal/webauthn` stay unchanged. Every T2e rule applies: lock order, the kill switch through the Registry, and audit outside the lock.

1. **Mint (rule 2).**
   - A session whose device stepped up within the last 5 minutes may mint a pairing code.
   - The code is 6 decimal digits from the injected random source, drawn uniformly by rejection sampling, with no modulo bias.
   - It is valid for 2 minutes, single-use, and stored with its issuing device.
   - At most 2 codes may be outstanding per issuing device; a third mint is refused.
   - Refused while killed, for a revoked device, or for an ended session.
2. **Redeem.**
   - Typing a code on the new device's terminal origin redeems it.
   - The lookup compares in constant time over every outstanding code, with no early exit that would leak which digit was wrong.
   - A match consumes the code and returns a pairing grant: single-use, valid 10 minutes, and carrying the issuer.
   - **Lockout:**
     - 5 failed redemptions since the last success cancel every outstanding code;
     - redemption is then refused for 2 minutes;
     - after that, a fresh code must be minted.
   - A failed redemption never reveals whether a code exists.
3. **Pair.**
   - With a pairing grant, one passkey registration against a `register` challenge bound to the grant, or one device-key registration (v1 message, ceremony `register`, over a `devicekey` challenge bound to the grant), creates a new device and a session for it.
   - Then rotate as on step-up (D30).
   - The new device's label defaults to "Paired device", and the issuer's device ID is recorded on it.
4. **Revocation and kill (rule 2).**
   - Revoking the issuer cancels its unredeemed codes and its unused grants, including a grant mid-ceremony; its outstanding challenges then fail.
   - Devices already paired from those codes stay, unless revoked themselves.
   - Kill and Reset drop every code, grant and lockout state; ClearKill revives none of them.
5. **Audit:** code minted, code redeemed, redemption failed (counted, never the typed value), lockout, device paired (with the issuer's short tag). No code value is ever written.

**Tests (RED first):**
- every refusal, and every boundary (2 minutes, 10 minutes, 5 minutes of freshness, 2 codes, 5 failures) at the limit and one past it;
- a uniform-distribution check on minting with a counting random source, plus a test that fails if modulo is used;
- a contended code: one winner, 10 of 10 plain runs;
- revoke-issuer racing a redemption and a mid-ceremony pairing: nothing pairs after the revoke returns;
- Kill racing redemption.

Run your own condition sweep. Report to `.tmp/lane-gd/report-t2f.md`.
