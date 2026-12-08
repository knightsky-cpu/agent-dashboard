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

## Later passes (proposal; briefed when W1 lands)

- **W1b:** pairing routes on top of T2f, and a registry state file in the state dir (devices and passkeys survive a restart; sessions do not).
- **W2 (page):** the terminal page under `terminal/web/`:
  - Session Tabs exactly as D61: it fits every Duo position and the desktop, auto-scrolls like a real terminal, has the 8-key bar with symbols;
  - xterm.js 6 with fit, WebGL and unicode11 (D40), vendored with SHA-256 pins by the lead;
  - the enrollment, step-up, pairing and devices screens.
- **Deploy (lead, owner's yes on each machine change):**
  - `labterm` as a systemd user service on the Delta;
  - `tailscale serve` HTTPS on its own port, pointing at the loopback listener;
  - the first bootstrap code read on the Delta, then the owner's first Touch ID enrollment in Safari.
