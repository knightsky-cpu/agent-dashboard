# Terminal wiring · the first usable terminal (owner, 2026-12-08)

The owner wants to type in a real terminal soon, and give feedback on how it looks and feels before the hardening pass: "we wire everything in and continually make changes as we find breakage". The libraries exist and are merged: `internal/gate`, `internal/session`, `internal/wsterm`, `internal/term`, `internal/pty`, `internal/webauthn`, `internal/device` and `internal/audit`. Nothing connects them yet. Review rule: AGENTS.md §9 "use first, harden later". Only code defects block a merge; test gaps go on `docs/hardening-followups.md`.

What does not change, now or later: the gateway listens on loopback only; `tailscale serve` (never Funnel) is the only way in; every request passes the existing gate (Host, Origin, body limit, `__Host-` cookie); a shell opens only for a session that has stepped up with a passkey; the kill switch works.

## Pass W1 · the gateway program and its API (lane GW; Charlie; Go)

Branch `t3/w1-wiring` from main. New files only:
- `terminal/gateway/cmd/labterm/` (the program);
- `terminal/gateway/internal/api/` (HTTP handlers);
- `terminal/gateway/internal/shells/` (tmux sessions on this host);
- `terminal/gateway/internal/admin/` (the local admin socket);
- their tests.

Do not change `internal/device`: pass T2f is changing it in parallel, and pairing routes come in W1b after it merges. The other `internal/` packages may change only where wiring truly needs a new exported seam; say which and why.

1. **The program.** `labterm serve` takes:
   - `--listen` (must be a loopback address and port; anything else is refused at start);
   - `--host` (the tailnet HTTPS name, required): the origin is `https://<host>`, the gate's only allowed Host is `<host>`, and the passkey RP ID is `<host>`;
   - `--state-dir` (created 0700; refuse it if it exists with wider permissions or another owner);
   - `--web` (the page directory, served read-only; if missing, a plain placeholder page);
   - `--machine` (this host's display name, for the shell list).

   It runs in the foreground with default signal handling (rule 13). SIGTERM shuts down cleanly: sockets close, PTYs close within their limit, and the admin socket is removed.
2. **Wiring.**
   - One `session.Table`, one `device.Registry` on it, one `wsterm.Bridge`, one `audit.Log` (metadata only, written under the state dir).
   - `session.OnEnd` calls `Bridge.End`.
   - The registry is the only kill-switch entry point (T2e stop 1).
   - Everything goes behind `gate.New`, with the route table below.
3. **Routes.** JSON in and out. Bodies are JSON objects under the gate's limit; binary values are base64url. Every route except the page, assets and the enrollment start needs a valid session (`Table.Touch` on the cookie).
   - `GET /`, `GET /assets/…`: the page.
   - `POST /api/enroll/begin {code}` gives `{grant}` (`BeginEnrollment`).
   - `POST /api/challenge {ceremony, grant?}` gives the challenge and the WebAuthn options the page needs (RP ID, user handle, algorithms `-7` only, `userVerification: "required"`, `attestation: "none"`). It binds to the grant or the session.
   - `POST /api/enroll/finish {grant, label, challenge, clientDataJSON, attestationObject}` creates the device and sets the session cookie.
   - `POST /api/stepup/finish {challenge, credentialId, clientDataJSON, authenticatorData, signature}` rotates the session and sets the new cookie.
   - `POST /api/passkeys/add {…}` adds a passkey to this device.
   - `GET /api/me` gives this device's ID, label and whether step-up is fresh.
   - `GET /api/devices`, and `POST /api/devices/revoke {target}` for self or another device (with the registry's freshness rules).
   - `GET /api/shells` lists this host's `lab-term-*` tmux sessions; `POST /api/shells {name?}` creates one (step-up fresh within 5 minutes).
   - `POST /api/ticket {shell}` gives a single-use socket ticket (`MintTicket`; step-up fresh within 5 minutes; the shell must exist).
   - `GET /ws?ticket=…&shell=…` uses the ticket (`UseTicket`), starts `tmux attach-session -t <shell>` in a PTY through `internal/term`, and hands it to `Bridge.Handler`. Set `TERM=xterm-256color` and `COLORTERM=truecolor` (rule 8). The size comes from the first resize message.
4. **Shells (`internal/shells`).**
   - Names are `lab-term-` plus `[a-z0-9-]{1,32}`; anything else is refused.
   - At most 8 per machine (D51).
   - tmux is found by absolute path, at start.
   - List with `tmux list-sessions -F '#{session_name}'`, keeping only the `lab-term-` names.
   - Create with `new-session -d -s <name>` in the user's home, with a login shell.
   - Never touch a session not named `lab-term-*`.
   - Commands run as list argv with no shell, with a timeout and a capped output.
5. **The admin socket (`internal/admin`).**
   - A Unix socket `admin.sock` in the state dir, mode 0600, accepting only peers with the same uid (peer credentials on Linux and macOS).
   - One line in, one line out. Commands:
     - `bootstrap` prints a fresh one-time code (`NewBootstrap`);
     - `kill`;
     - `clear-kill`;
     - `reset`;
     - `status` (counts only).
   - `labterm admin <command> --state-dir …` is the client. This is how the owner gets the first code: on the Delta itself, never through the web.
6. **Logs.** Metadata only (rule 5): no codes, tickets, cookies, keys, challenges or shell content.

**Tests (RED first, the use-first rule applies):**
- An end-to-end `httptest` flow with a synthetic P-256 authenticator: copy the helper from the webauthn tests into this package's tests. It runs bootstrap, then enroll, then step-up, then create a shell, then a ticket, then a socket with a fake shell command instead of tmux (make the argv injectable), echoing bytes both ways.
- Refusals:
  - no cookie, stale step-up, a used ticket, a bad shell name, more than 8 shells;
  - a non-loopback `--listen`;
  - a wide state dir;
  - an admin peer with another uid (where testable);
  - killed (every route refuses and open sockets close);
  - revoke (that device's sockets close at once).
- The sandbox may block loopback listeners; say which tests need the lead's run outside it.

Report to `.tmp/lane-gw/report-w1.md`.

**W1 stop 1 resolution (lead, 2026-12-08).** The builder was right: first enrollment happens before any session exists. Routes are authorised in one of two ways:
- **By grant, with no session needed:** `POST /api/enroll/begin` (by bootstrap code), `POST /api/challenge` with a `grant` and ceremony `register`, and `POST /api/enroll/finish`. Each is checked by the registry against the grant: single use, expiry, and the binding of the challenge to the grant.
- **By session:** every other route, through `Table.Touch` on the cookie. That covers `/api/challenge` without a grant (step-up, add passkey and device key), step-up finish, the passkey add, me, devices, revoke, shells, ticket and ws.

`enroll/finish` sets the first session cookie. A wrong or used grant gets the registry's refusal, mapped to one generic 403 that never says which part failed.

**W1 stop 2 resolution (lead, 2026-12-08).** The builder was right: the registry has no read API, and the brief forbade changing `internal/device` while T2f was in flight. T2f is now merged on main, so W1's branch is rebased onto it and these rules apply:
1. **Registry reads.** W1 may add read-only methods to `internal/device` (a new file `read.go` and its tests), each one `with` call that returns copies, never pointers into state:
   - `Devices() []DeviceInfo`, with `{ID, Label, Created, Revoked, Passkeys int, DeviceKeys int, PairedBy string}`;
   - `DeviceInfo(id) (DeviceInfo, bool)`;
   - `CredentialIDs(deviceID) [][]byte`, for `allowCredentials`;
   - `Counts()`, for admin status.
   No second device catalog in the HTTP layer. No other change to the registry's existing code.
2. **Pairing routes (folded in from W1b),** on T2f's registry API, following the contract's conventions:
   - `POST /api/pair/mint` returns `{code, expiresAt}` (session; step-up fresh);
   - `POST /api/pair/redeem {code}` returns `{grant}` (no session; a refusal is the generic 403);
   - `POST /api/challenge {ceremony: "register", grant}` also accepts a pairing grant;
   - `POST /api/pair/finish {grant, label, challenge, clientDataJSON, attestationObject}` returns `{device}` and sets the cookie.
3. **The W1–W2 API contract** later in this file is binding. W2 is already built against it.

**W1 stop 3 resolution (lead, 2026-12-08): loopback listeners in the sandbox.** The Charlie sandbox denies binding a loopback listener. That is known, and it is not a stop. Every earlier gateway pass met it, and the lead reruns those tests outside the sandbox.
- Run the suites with the listener-dependent tests skipped (for example `go test ./... -skip '<pattern>'`, or the `wsterm` package left out), and keep going.
- Write your own listener-dependent tests: the end-to-end `httptest.NewServer` flow and the WebSocket echo. When the sandbox denies the bind, they report a skip with a clear message.
- Use `httptest.NewRecorder`, with no listener, for every route test that can do without one.
- List every test you could not run under "Not run". The lead runs them on the Mac.
- A sandbox denial of anything else is still a stop.

**W1 stop 4 resolution (lead, 2026-12-08).** Stop 3 now covers every listener a test creates for itself: loopback TCP, and Unix sockets in the test's own temporary directory (the admin socket included).
- When the sandbox denies the bind, the test skips with a clear message, and the work goes on.
- Implement peer-credential checking for real: `SO_PEERCRED` on Linux, `LOCAL_PEERCRED` / `getpeereid` on macOS, through `golang.org/x/sys`-free standard-library syscalls. If the standard library cannot do it on one of the two systems, stop and say which.
- Keep its tests listener-based (they skip in the sandbox), and add a unit test of the uid decision itself that needs no listener.
- Your partial work from the last run is still in the worktree. Keep it and finish the pass: the program, the admin server and client, the page and assets, the JSON errors (wrap the gate's refusals so the page always gets the contract's error JSON), the shells' `attached` flag, and full verification.
- A sandbox denial of anything that is not a test's own listener is still a stop.

## Later passes (proposal; briefed when W1 lands)

- **W1b:** a registry state file in the state dir (devices and passkeys survive a restart; sessions do not).
- **W2 (page):** the terminal page under `terminal/web/`:
  - Session Tabs exactly as D61: it fits every Duo position and the desktop, auto-scrolls like a real terminal, has the 8-key bar with symbols;
  - xterm.js 6 with fit, WebGL and unicode11 (D40), vendored with SHA-256 pins by the lead;
  - the enrollment, step-up, pairing and devices screens.
- **Deploy (lead, owner's yes on each machine change):**
  - `labterm` as a systemd user service on the Delta;
  - `tailscale serve` HTTPS on its own port, pointing at the loopback listener;
  - the first bootstrap code read on the Delta, then the owner's first Touch ID enrollment in Safari.

## Pass W2 · the terminal page (lane GT; Bravo; page bar plus the security rules below)

Branch `t3/w2-page` from main. Files: new `terminal/web/` files (`index.html`, `app.css`, JavaScript modules) and their tests under `tests/js/terminal-*.test.mjs`. Never change `terminal/web/vendor/` (the lead vendored xterm 6.0.0, fit 0.11.0 and webgl 0.19.0 there, pinned in `SHA256SUMS`). Plain ES modules, no build step, no npm. W1 is building the server in parallel. Its routes and payloads are in Pass W1 item 3, and the page is built against that contract with a fake fetch and a fake WebSocket in the tests.

1. **The terminal itself (owner: "i just want a real terminal experience").**
   - Use Continuity's settings exactly:
     - `cursorBlink: true`, `customGlyphs: true`;
     - `fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'`, `fontSize: 14`, `fontWeight: 'normal'`, `fontWeightBold: 'bold'`;
     - `lineHeight: 1`, `letterSpacing: 0`;
     - `drawBoldTextInBrightColors: true`, `scrollOnUserInput: true`, `convertEol: false`.
   - Theme:
     - background `#101713`, foreground `#edf4eb`;
     - cursor `#edf4eb`, cursorAccent `#101713`;
     - selection `#3b5949`, inactive selection `#293d32`;
     - black `#17191c`, red `#ff5f57`, green `#5af78e`, yellow `#f3f99d`, blue `#57c7ff`, magenta `#ff6ac1`, cyan `#9aedfe`, white `#f1f1f0`;
     - brightBlack `#686868`; every other bright colour is the same as its normal one, except brightWhite `#ffffff`.
   - `FitAddon` on every size change (a `ResizeObserver` plus `visualViewport` resize), then send `{"type":"resize","rows":R,"cols":C}` as a text frame. The PTY's bytes arrive as binary frames; keystrokes are sent as binary frames.
   - `new WebglAddon()` with no argument (rule 9); on failure or context loss, fall back to the DOM renderer silently.
   - **Auto-scroll (D61, blocking):**
     - new output keeps the view on the newest line;
     - typing or a key-bar press jumps to the bottom;
     - when the owner has scrolled up, the view stays and a "↓ latest" button appears until they are back at the bottom.
2. **Layout (D61, blocking).**
   - Session Tabs: one row of tabs, one per open shell (machine colour dot, machine name, shell name, shortening with ellipsis), plus a + that opens the shell picker. At most 6 open.
   - Below 600 CSS px wide, the tabs fold into one button for the current shell, with a list, plus +.
   - The page fills the screen:
     - use `100dvh` and the safe-area insets;
     - when the on-screen keyboard opens, the terminal and key bar shrink to the visual viewport, so the key bar sits just above the keyboard;
     - nothing is ever past any edge, in any Duo position or orientation, or on the desktop.
   - **Touch screens** (`pointer: coarse`) get a key bar:
     - 8 equal keys: esc, tab, ctrl, alt and the four arrows, plus ⋯, which switches to the symbols `| ~ / - _ \` \ $`;
     - ctrl and alt are sticky for the next key: ctrl turns a letter into its control byte, and alt prefixes ESC;
     - the arrows send the cursor sequences, which respect the terminal's application cursor mode.
   - The machine colour sits on the terminal frame (D54). The terminal's own colours are the theme above.
3. **Shells.**
   - The picker lists this host's shells (`GET /api/shells`) under the host's machine name, and offers "+ new" (`POST /api/shells`).
   - Other machines appear as "not connected yet" until terminal agents exist.
   - Opening a shell gets a ticket (`POST /api/ticket`), then opens `wss://<host>/ws?ticket=…&shell=…`.
   - Reconnect on a dropped socket with backoff, getting a fresh ticket each time. tmux keeps the shell.
   - Closing a tab only detaches; ending a shell is an explicit confirm.
4. **Sign-in screens.**
   - **No session:** "Enter your one-time code", which calls `/api/enroll/begin`. On success, create the passkey with `navigator.credentials.create` (RP ID = this host, ES256 only, user verification required, attestation none) and finish with `/api/enroll/finish`. The label defaults to the browser's platform name.
   - **Session without a fresh step-up:** "Unlock with Touch ID", which calls `navigator.credentials.get`, then `/api/stepup/finish`.
   - **A device list:** this device marked, revoke with a confirm. Pairing comes in W1b, so put a placeholder "Pair a device" section there.
   - **Errors:** plain words, never a raw code.
5. **Security on the page.**
   - No inline scripts or styles. Everything is served from the same origin.
   - Nothing is stored in `localStorage` except the last open tabs (shell names only).
   - No secrets, tickets or terminal content are ever logged to the console.

**Tests (RED first):** node tests for:
- the key mapping (ctrl and alt sticky, arrows in both cursor modes, symbols);
- base64url conversion;
- the tab model (open, switch, max 6, fold below 600);
- the auto-scroll decision (at bottom, scrolled up, typing);
- the request payloads against the W1 contract with a fake fetch;
- reconnect with backoff on a fake socket.

The lead checks the real page in the browser at 382×562, 562×382, 669×951, 786×669, 951×669 and 1440×900 before review, and on the Duo simulator.

Report to `.tmp/lane-gt/report-w2.md`.

## The W1–W2 API contract (lead, 2026-12-08; binding on both passes)

W2 stop 1 resolution. The builder was right: W1 item 3 left shapes open and had no way to end a shell. This section is the contract. W1 is already building; on bring-back the lead aligns it to this section, with a small fix pass if it differs.

**General rules:**
- JSON bodies; binary values are base64url with no padding; times are epoch milliseconds.
- Errors are `{"error": "<code>"}` with these codes:
  - 400 `bad_request`;
  - 401 `unauthorized` (no or expired session: show sign-in);
  - 403 `stepup_required` (show "Unlock with Touch ID");
  - 403 `forbidden` (generic, never says which check failed);
  - 404 `not_found`;
  - 409 `limit` (8 shells, 2 passkeys or keys, and similar);
  - 503 `killed`.

**Enrollment and sign-in:**
- `POST /api/enroll/begin {code}` returns `{grant}`.
- `POST /api/challenge {ceremony, grant?}`, where `ceremony` is `register`, `assert` or `devicekey`, returns:
  - `{challenge, rpId, timeoutMs: 60000, userVerification: "required"}`;
  - for `register`, also `rp: {id, name: "Lab terminal"}`, `user: {id, name, displayName}`, `pubKeyCredParams: [{type: "public-key", alg: -7}]` and `attestation: "none"`;
  - for `assert`, also `allowCredentials: [{type: "public-key", id}]` with this device's passkeys.
  - **`user.id` is 16 fresh random bytes for every registration.** Never reuse one across devices: iCloud Keychain replaces a passkey that has the same RP and user ID, which would delete another device's passkey (D60/D61: one passkey per device).
  - `user.name` is `lab-terminal · <label>`.
- `POST /api/enroll/finish {grant, label, challenge, clientDataJSON, attestationObject}` returns `{device: {id, label}}` and sets the cookie.
- `POST /api/stepup/finish {challenge, credentialId, clientDataJSON, authenticatorData, signature}` returns `{stepUpUntil}` and sets the rotated cookie.
- `POST /api/passkeys/add {challenge, clientDataJSON, attestationObject}` returns 204.

**This device and others:**
- `GET /api/me` returns `{device: {id, label}, stepUpFresh, stepUpUntil (or null), machine}`.
- `GET /api/devices` returns `{devices: [{id, label, created, self, passkeys}]}`.
- `POST /api/devices/revoke {target}` returns 204.

**Shells and the socket:**
- `GET /api/shells` returns `{machine, max: 8, shells: [{name, attached}]}`.
- `POST /api/shells {name?}` returns 201 `{name}`; without a name, the server picks the next `lab-term-N`.
- `POST /api/shells/end {name}` returns 204 (step-up fresh; it runs `tmux kill-session` on a `lab-term-*` name only).
- `POST /api/ticket {shell}` returns `{ticket, expiresAt}`.
- `GET /ws?ticket=…&shell=…` is the WebSocket:
  - server to client: binary frames of PTY bytes;
  - client to server: binary frames of input, and text frames of `{"type": "resize", "rows", "cols"}` only.

**For W2's Node runs on the Bravo:** the sandbox hides assertion details when `node --test` isolates each file in its own process. Add `--test-isolation=none` to see the real RED (the PH2 builder needed the same). The command otherwise stays as AGENTS.md §5 gives it.
