# P4b design: the accounts and usage panel

Track 2 · branch `p4/accounts` · 2026-12-06. Built on Part 3 (`proposal-2026-12-06/accounts-and-usage-panel.md`) and the P4 contract (`docs/p4-design.md`, on branch `p4/ops`).

## 0. Owner decisions (2026-12-06)

- **D-A1:** emails masked by default; the full address is revealed only under terminal-tier authorization. That authorization does not exist yet, so **P4b never reveals**. Masking happens on the server: the full address never reaches the browser.
- **D-A2:** Codex limits come passively, from P1 `token.usage.rate_limits` events. No app-server.
- **D-A3:** hub accounts only.
- **D-A4:** usage every 5 min, account details every 30 min, on-demand refresh at most once per 60 s.
- **D-A5:** a header chip ("Claude 42% wk") that opens the full panel.
- **E-A1 to E-A5 are not approved.** No real account command has been run. The feed ships **disabled**: it runs nothing until the P1 lead enables it, after the owner approves the experiments. Everything here is built and tested on synthetic output.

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

- `Feed(runner, clock, enabled=False)`. `runner(argv, timeout) → (returncode, stdout_bytes)`. The production runner uses `subprocess.run` with `stdin=DEVNULL`, `stderr=DEVNULL`, a 30 s timeout and a 1 MiB output cap, and never a shell.
- **Fixed commands** (argv lists, never built from input):
  - `["claude", "auth", "status", "--json"]` (account, every 30 min);
  - `["claude", "-p", "/usage", "--output-format", "stream-json", "--no-session-persistence"]` (usage, every 5 min);
  - `["agy", "usage", "--json"]` (usage, every 5 min).
- **Parsers** fail closed: on an unknown shape they return `{"status": "unsupported"}`, never a guess and never the raw text.
  - Claude account: `loggedIn`, `subscriptionType`, `planTier`, `orgName` (kept only as a boolean "has organisation"), `email` (masked at once and dropped).
  - Claude usage: the last stream-json line that carries a usage report; its limit rows keep `kind`, `group`, `percent`, `resets_at`, `severity`, `is_active` only. `extra_usage` keeps only whether it exists.
  - agy: groups "Gemini Models" and "Claude and GPT models", each with Weekly and Five Hour buckets; keep `remaining_fraction` (converted to percent used) and `reset_time`.
- **Masking:** `mask_email("user@example.com") == "u•••@e•••.com"`. Non-strings and strings without one `@` give `"hidden"`.
- **Cache and cadence:** each command's last result is kept with its `as_of` time. `tick(now)` runs only what is due.
- **Its own thread (R8):** `start(stop_event)` runs `run(stop_event)` on one daemon thread named `accounts-feed`. Each pass calls `step(now)`, then waits `TICK_EVERY` (30 s) or until a refresh is requested. `step` runs a requested forced refresh of usage and account, otherwise whatever is due. No command ever runs on an HTTP handler thread or in live.py's `/live.json` loop. A disabled feed starts no thread. `run` never raises, and returns once `stop_event` is set (within 30 s; at once if the caller also sets `_wake`).
- **Refresh requests:** `request_refresh(now)` only sets `refresh_wanted` and wakes the thread. It refuses (returns False) within 60 s of the previous accepted request (`REFRESH_FLOOR`).
- **Route:** `route(path, query) → (bytes, content_type) | None` for `/accounts.json`. With `?refresh=1` it calls `request_refresh(clock())` and still returns the **cached** body at once; the new reading appears on a later poll. Disabled feed: `{"enabled": false, "providers": []}`. Enabled: `{"enabled": true, "providers": [{"provider": "claude"|"agy", "account": {...masked}, "meters": [...], "as_of": float, "status": "ok"|"unsupported"|"error"|"pending"}]}`.
- `send(handler, path, query) → bool` answers `/accounts.json` on a `BaseHTTPRequestHandler` (200, `Content-Type`, `Content-Length`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`) and returns True; any other path returns False and touches nothing.
- LP2 wires the route into `live.py` with the feed disabled (spec in §5). No account command or feed thread starts.

## 3. Browser

- `accounts-model.js` (pure):
  - `cards(serverBody, state, now)` gives one card per provider: Claude and agy from the server body; Codex from the newest `token.usage.rate_limits` in the store, labelled "from the last Codex turn on <machine>, N min ago", never "live". `<machine>` is the display name from `state.machines` for the id mapped through `/snapshot` `machine_id` (`session.machine` if present, else `session.host`), falling back to that id when no display name exists; an unmapped host reads "unknown machine". The raw `host_id` and the `/live.json` `host` field are never shown.
  - `meters` per card: percent used, "resets in …", and colour. Claude's own severity wins; elsewhere amber at ≥80% and orange at ≥95%.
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

## 5. Wiring (LP2; feed disabled)

LP2 wires `/accounts.json` under the P4 route exception in AGENTS.md §7. The feed stays **disabled** (`enabled=False`, no thread, no command) until the owner approves E-A1 to E-A5. Serving the disabled body does not enable those experiments.

1. `import accounts_feed` sits with the other imports at the top of `live.py` (both files are in `skill/scripts/`).
2. In `Handler.do_GET`, these two lines run after the Host and `?k=` checks and the ops response block, and **before** the existing P1 dispatch and live.py's `body = kind = None` line. `send` writes the whole response, so the handler returns before that line could reset anything (R4). Any other path returns False and falls through unchanged.

```python
        if ACCOUNTS.send(self, path, query):
            return
```

3. At module start-up: `ACCOUNTS = accounts_feed.Feed(accounts_feed.subprocess_runner, time.time, enabled=False)`. LP2 never calls `start`, `tick` or `step`: no worker is needed to serve the disabled body. Enabling readings and starting the feed's own worker are outside LP2 and require the experiment approvals. Do **not** call `tick` from live.py's refresh loop (R8).

`tests/test_accounts_feed.py` (`WiringTests`) reads the python block above from this file, puts it into a fake `BaseHTTPRequestHandler` shaped like live.py's `do_GET` (key check, the snippet, `body = kind = None`, a 404 fallback) and checks that `/accounts.json` gets a 200 with the feed's body, that `?refresh=1` runs no command, that other paths still reach the old routes, and that a request without the key is still a 404.

`tests/test_ops_wiring.py` also exercises the real `live.Handler` and a fresh import of `live.py` with external commands and thread starts guarded. The production feed is disabled, and both plain and refresh requests return `{"enabled": false, "providers": []}`.

## 6. Open questions for the owner

- **The 5-minute `claude -p /usage` poll is a headless Claude session.** It runs the user's hooks like any other session. Once P2 hooks exist, that session will report itself and show in Agent Activity every 5 minutes. Should it be hidden there (for example by a marker the hooks recognise), or shown as what it is? This needs an owner decision before E-A1 is run.
- E-A1 to E-A5 are still not approved. `/accounts.json` is wired to the disabled feed; readings stay off, with no feed thread or account command.
