# P4b design: the accounts and usage panel

Track 2 · branch `p4/accounts` · 2026-12-06. Built on Part 3 (`proposal-2026-12-06/accounts-and-usage-panel.md`) and the P4 contract (`docs/p4-design.md`, on branch `p4/ops`).

## 0. Owner decisions (2026-12-06)

- **D-A1:** emails masked by default; the full address is revealed only under terminal-tier authorization. That authorization does not exist yet, so **P4b never reveals**. Masking happens on the server: the full address never reaches the browser.
- **D-A2:** Codex limits come passively, from P1 `token.usage.rate_limits` events. No app-server.
- **D-A3:** hub accounts only.
- **D-A4:** usage every 5 min, account details every 30 min, on-demand refresh at most once per 60 s.
- **D-A5:** a header chip ("Claude 42% wk") that opens the full panel.
- **E-A1 to E-A5 were approved by the owner and run by the lead on 2026-12-06.** The experiments established that these commands consume no model tokens, incur no cost, create no conversation, and complete their hooks successfully. LP3 aligns the parsers with the observed output shapes and enables the hub feed at server startup. All fixture values remain invented; no account details or readings are recorded here.

## 1. Files (all new)

```
skill/scripts/accounts_feed.py         server side: runner, parsers, cache, cadence, masking, route
skill/assets/ops/js/accounts-model.js  pure: server JSON + store state → cards, meters, contexts
skill/assets/ops/js/accounts-panel.js  DOM: mountAccountsChip, mountAccountsPanel
tests/test_accounts_feed.py
tests/js/ops-accounts-model.test.mjs
tests/js/ops-accounts-panel.test.mjs
tests/js/ops-accounts-cross.test.mjs     store.reduce → cards; skipped until p4/ops is merged
tests/fixtures/p4b/                    synthetic command outputs and bodies
```

## 2. Server: `accounts_feed.py` (Python 3.9, stdlib)

- `Feed(runner, clock, enabled=False, cwd=None)`. `runner(argv, timeout, cwd) → (returncode, stdout_bytes)`. The production runner creates the supplied dedicated working folder with mode 0700 if missing, then uses `subprocess.run` with that `cwd`, `stdin=DEVNULL`, `stderr=DEVNULL`, a 30 s timeout and a 1 MiB output cap, and never a shell. The fixed folder is `<dashboard folder>/.state/accounts`: reusing it avoids leaving a new Claude project folder per poll on Linux. The feed remains disabled by default for safe imports; `live.main()` enables it with the dashboard folder known.
- **Fixed commands** (argv lists, never built from input):
  - `["claude", "auth", "status", "--json"]` (account, every 30 min);
  - `["claude", "-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence"]` (usage, every 5 min);
  - `["agy", "usage", "--json"]` (usage, every 5 min).
- **Parsers** fail closed: on an unknown shape they return `{"status": "unsupported"}`, never a guess and never the raw text.
  - Claude account: `loggedIn`, `subscriptionType`, `planTier`, `orgName` (kept only as a boolean "has organisation"), `email` (masked at once and dropped). The command also returns `authMethod`, `apiProvider`, `analyticsDisabled`, `projectsDirectory`, `configDirectory`, `loginExpiresAt`, `consoleProfileSignInOffered`, `orgId`, `storedClaudeAiLogin` and `storedLoginOrganizationUuid`; none is copied into the parsed account or HTTP body.
  - Claude usage: JSON lines begin with `system` hook and init records, followed by `assistant` and then `result`. Read the top-level `usage_report` of the last `assistant` line. Its `rate_limits.limits` rows keep `kind`, `group`, `label` from `scope.model.display_name` (null when absent), `percent` (0–100), `resets_at` (ISO, including `+00:00` offsets), `severity` and `is_active`. `usage_report.session` is discarded. `rate_limits.extra_usage.is_enabled` is kept as the boolean `has_extra_usage`; currency, limit, credits and utilization never leave the parser. Missing `rate_limits` or empty `limits` is a valid `status: "ok"` result with no meters and `plan_limits: false`; limits present give `plan_limits: true`. Missing reports and mistyped known rows fail closed. Stream-json requires the fixed `--verbose` flag.
  - agy: the JSON envelope carries `conversation_id`, `status`, `response`, `duration_seconds`, `num_turns`, `usage` and `command`; only `command.data.groups` is read. Accept group names "Gemini Models" and "Claude and GPT models", and bucket `window` values `weekly` and `5h`. The window becomes the meter kind, `remaining_fraction` becomes percent used, and `reset_time` becomes `resets_at`. Bucket ids, names and descriptions are discarded. Unknown groups and windows are skipped; malformed known readings or no known meter fail closed.
- **Masking:** `mask_email("user@example.com") == "u•••@e•••.com"`. Non-strings and strings without one `@` give `"hidden"`.
- **Cache and cadence:** each command's last result is kept with its `as_of` time. `tick(now)` runs only what is due.
- **Its own thread (R8):** `start(stop_event)` runs `run(stop_event)` on one daemon thread named `accounts-feed`. Each pass calls `step(now)`, then waits `TICK_EVERY` (30 s) or until a refresh is requested. `step` runs a requested forced refresh of usage and account, otherwise whatever is due. No command ever runs on an HTTP handler thread or in live.py's `/live.json` loop. A disabled feed starts no thread. `run` never raises, and returns once `stop_event` is set (within 30 s; at once if the caller also sets `_wake`).
- **Refresh requests:** `request_refresh(now)` only sets `refresh_wanted` and wakes the thread. It refuses (returns False) within 60 s of the previous accepted request (`REFRESH_FLOOR`).
- **Route:** `route(path, query) → (bytes, content_type) | None` for `/accounts.json`. With `?refresh=1` it calls `request_refresh(clock())` and still returns the **cached** body at once; the new reading appears on a later poll. Disabled feed: `{"enabled": false, "providers": []}`. Enabled: `{"enabled": true, "providers": [{"provider": "claude"|"agy", "account": {...masked}, "meters": [...], "as_of": float, "status": "ok"|"unsupported"|"error"|"pending"}]}`.
- `send(handler, path, query) → bool` answers `/accounts.json` on a `BaseHTTPRequestHandler` (200, `Content-Type`, `Content-Length`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`) and returns True; any other path returns False and touches nothing.
- LP2 wired the route with imports disabled. LP3 enables the feed and starts its dedicated worker only inside `live.main()` (spec in §5). Claude provider bodies include `plan_limits` (null before a good usage reading) and the `has_extra_usage` boolean.

## 3. Browser

- `accounts-model.js` (pure):
  - `cards(serverBody, state, now)` gives one card per provider: Claude and agy from the server body; Codex from the newest `token.usage.rate_limits` in the store, labelled "from the last Codex turn on <machine>, N min ago", never "live". `<machine>` is the display name from `state.machines` for the id mapped through `/snapshot` `machine_id` (`session.machine` if present, else `session.host`), falling back to that id when no display name exists; an unmapped host reads "unknown machine". The raw `host_id` and the `/live.json` `host` field are never shown.
  - `meters` per card: percent used, "resets in …", and colour. Claude's scoped meters include the model label. Claude's own severity wins; elsewhere amber at ≥80% and orange at ≥95%. `plan_limits: false` suppresses meters and shows "No plan limits reported"; a failed subsequent reading retains the failure note and dated cached result.
  - `chip(cards)` gives the header text (for example "Claude 42% wk") or "Accounts" when there is nothing.
  - `contexts(state)`: per session, Codex `last_input_tokens / context_window` (the newest turn) marked "≈"; a dash when `last_input_tokens` is absent. The cumulative `input_tokens` is never used (F4). Claude and agy "not available until P2".
  - **The one adapter** reads only `state.sessions` (`docs/p4-design.md` §6): records with `harness === "codex"` and a `usage` object; `usage.rate_limits.{primary,secondary}.{used_percent, window_minutes, resets_at}`, `usage.last_input_tokens`, `usage.context_window`, and `usageTs` (envelope `ts`, epoch seconds). The old `state.codex` shape, `plan_type` and `resets_in_seconds` are gone: P1 never sends them (F2), so the Codex card has no plan.
  - `tests/js/ops-accounts-cross.test.mjs` runs P1-shaped flat envelopes (plus `id` and `ts_ingest`) through the p4/ops `store.reduce` and then `cards` / `contexts`. It skips with "store.js arrives with p4/ops" until that branch is merged.
- `accounts-panel.js` (DOM): it is self-contained (own `esc`), with no import from `p4/ops` modules, so this branch tests alone. It exports `mountAccountsChip(el, ctx)` and `mountAccountsPanel(el, ctx)`, each returning `{update(), destroy()}` (see `docs/p4-design.md` §5).
  - The panel fits 382×562 as a full-width card stack, and uses a side column at ≥ 900 px.
  - No `style=` attribute is ever rendered (the page's CSP has no `'unsafe-inline'` for styles). Meter colours and bar widths travel as `data-c` / `data-w` and are written through the CSSOM after each paint, re-checked as hex and 0-100.
  - Context row session labels are the first 8 characters followed by "…"; the full session id is never inserted into the DOM.
  - When `enabled` is false it says "Account readings are off until the owner approves them" and still shows the passive Codex card.

## 4. Privacy

- Only masked emails ever leave the server.
- No token, key or `auth.json` content is ever read.
- Fixtures are invented: `user@example.com`, plan names like `plan-a`, percentages chosen by hand.

## 5. Wiring (LP2 route; LP3 startup)

LP2 wired `/accounts.json` under the P4 route exception in AGENTS.md §7. Following the approved experiments, LP3 enables readings at server startup. Module imports still construct only a disabled feed and start no thread or command.

1. `import accounts_feed` sits with the other imports at the top of `live.py` (both files are in `skill/scripts/`).
2. In `Handler.do_GET`, these two lines run after the Host and `?k=` checks and the ops response block, and **before** the existing P1 dispatch and live.py's `body = kind = None` line. `send` writes the whole response, so the handler returns before that line could reset anything (R4). Any other path returns False and falls through unchanged.

```python
        if ACCOUNTS.send(self, path, query):
            return
```

3. At module import: `ACCOUNTS = accounts_feed.Feed(accounts_feed.subprocess_runner, time.time, enabled=False)`. In `main()`, after the server is constructed, replace it with `Feed(accounts_feed.subprocess_runner, time.time, enabled=True, cwd=folder / ".state" / "accounts")` and start its worker before serving requests. On server exit, set the worker stop and wake events. Do **not** call `tick` from live.py's refresh loop or an HTTP handler (R8).

`tests/test_accounts_feed.py` (`WiringTests`) reads the python block above from this file, puts it into a fake `BaseHTTPRequestHandler` shaped like live.py's `do_GET` (key check, the snippet, `body = kind = None`, a 404 fallback) and checks that `/accounts.json` gets a 200 with the feed's body, that `?refresh=1` runs no command, that other paths still reach the old routes, and that a request without the key is still a 404.

`tests/test_ops_wiring.py` also exercises the real `live.Handler` and a fresh import of `live.py` with external commands and thread starts guarded: import-only plain and refresh requests return `{"enabled": false, "providers": []}`. `tests/test_accounts_feed.py` additionally drives `main()` with a fake server, fake threads and fake runner, proving startup enables the worker with the fixed cwd, only the three fixed commands reach the runner, handlers use the cache behind authentication, and shutdown signals the worker. No test opens a socket or runs an account command.

## 6. Open questions for the owner

- **The 5-minute `claude -p /usage` poll is a headless Claude session.** It runs the user's hooks like any other session. Once P2 hooks exist, that session will report itself and show in Agent Activity every 5 minutes. Should it be hidden there (for example by a marker the hooks recognise), or shown as what it is? Hiding these poll sessions needs P2 hooks and remains outside LP3.
