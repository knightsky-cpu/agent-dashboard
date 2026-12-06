# P4 lane P: finish the ops page and wire it into live.py

For: the Codex builder of lane P. Worktree `.worktrees/lane-p`, branch `p4/lane-p`. Read `AGENTS.md` first; it wins over this brief. The design contract is `docs/p4-design.md`, with `docs/p4-routes.md` (routes, headers, nonce CSP) and `docs/p4b-accounts.md` (the accounts feed and panel). The Track 2 handoff that this lane continues is at `.tmp/lane-p/handoff-t2.md` (read-only context; this brief decides where they differ).

Lane P takes over Track 2's work: the Option D page (`/ops`), the focused views (`/view/<area>`), and the accounts panel. Both of Track 2's branches are on `p4/lane-p` as two commits, unchanged. All suites were green there: Python 402 tests on 3.15 and 3.9, Node 498 tests.

## Your lane: the files you may change

- `skill/assets/ops/**`
- `skill/scripts/ops_routes.py`, `skill/scripts/accounts_feed.py`
- `skill/scripts/live.py`, **in pass LP2 only**, for the wiring in LP2 and nothing else (owner exception in AGENTS.md §7, the P4 page routes)
- `docs/p4-design.md`, `docs/p4-routes.md`, `docs/p4b-accounts.md`, only to keep them true to the code you change
- `tests/test_ops_routes.py`, `tests/test_accounts_feed.py`, `tests/js/ops-*.test.mjs`, `tests/fixtures/p4/**`, `tests/fixtures/p4b/**`, `tests/tools/ops_dev_server.py`, and in LP2 a new `tests/test_ops_wiring.py`

Not yours: `template.html`, `snapshot.py`, `build.py`, `probe.py`, `collector.py`, `hub_store.py`, `hub_pull.py`, every other test, and anything else. If a step seems to need one of them, stop and report.

## Ground rules

- **Python 3.9** for every Python file; standard library only.
- **JavaScript:** ES modules as already used; tests with Node's built-in runner only. No npm packages, no browser runs, no headless Chromium, no Playwright: the visual and WebKit checks are the lead's.
- **No sockets in Python tests.** Drive `live.Handler` built with `Handler.__new__` and fakes, as `tests/test_hub_routes.py` does. The dev server (`tests/tools/ops_dev_server.py`) is a tool: you may change it, but do not start it.
- **The accounts feed stays disabled** and runs no account command: the owner has not approved experiments E-A1 to E-A5. Tests use only synthetic outputs under `tests/fixtures/p4b/`.
- **Security rules already built stay intact:** the per-response nonce CSP with no `'unsafe-inline'` or `'unsafe-eval'`; no `style="…"` in markup; all data text through `esc` and all colours through `hex`; the machine `host` field and `collector` block never read or rendered.
- **Privacy:** fixtures invented only (machine names like `alpha`, labels like `lane-1`).

## Pass LP1 · finish the page (Track 2 items B to E)

Lead decision on Track 2 item A: the ops page and the accounts panel merge together in this lane, so the boot lists keep their accounts entries and no interim 404 handling is needed.

1. **`/view/accounts` loads history without events** (Track 2 item B). Today it shows "No Codex turn seen yet" because, with `events: false`, it never loads `/history`, so `state.sessions` stays empty. Add a history-only backfill for views with `feed: true, events: false`: the same bounded backfill as `/ops` (from `max(0, last_id − 400)`), no `/events` connection, re-polled with the 15-second snapshot cycle. Files: `feed.js`, `views.js` and their tests.
2. **The dev server serves `/accounts.json`, and the deprecated wrappers go** (Track 2 item C). `tests/tools/ops_dev_server.py` returns the feed's disabled body for `/accounts.json` and switches to `ops_routes.respond()`. Then remove `ops_routes.route()` and `ops_routes.headers()` and their tests, and update `docs/p4-routes.md`.
3. **Accounts panel text** (Track 2 item D). Label each account row with the machine's display name from `/live.json` (the same name the machine blocks show), falling back to the id only when there is none. In context rows, show a session id as its first 8 characters followed by "…"; the full id is never written into the DOM.
4. **Clean-ups** (Track 2 item E). Fix the comment above the boot script in `index.html` (it is a nonce, not a hash). Remove `maskEmail` from `fmt.js` and its tests: the server masks emails, and nothing in `skill/` calls it.

## Pass LP2 · wire the routes into live.py (Track 2 item H)

Only after LP1 is committed. Wire, exactly as `docs/p4-routes.md` ("Wiring") and `docs/p4b-accounts.md` §5 say:
- `ops_routes.respond(path)` for `/ops`, `/view/<area>` (`machines`, `pipeline`, `graph`, `terminal`, `accounts`) and `/ops/assets/…`;
- `ACCOUNTS.send(self, path, query)` for `/accounts.json`, with the feed disabled.

Both run **after** the existing Host and `?k=` checks, return early on a hit, and leave every existing route (`/`, `/live.json`, `/chat.json`, `/phone.json`, and the P1 routes `/events`, `/history`, `/snapshot`) byte-for-byte unchanged in behaviour. No port, bind, Host or key change. `/rollups` is not built yet: do not add it. `/view/terminal` stays a static link to the terminal origin.

Tests (`tests/test_ops_wiring.py`, fake handlers, no sockets):
- each new route answers 200 with the key and 404 without it or with another Host;
- unknown `/view/x` and asset paths outside `skill/assets/ops/` (including `..`, encoded `%2e%2e` and absolute paths) give 404;
- each page response carries its own nonce, which differs between two requests;
- `/accounts.json` returns the disabled body and starts no subprocess;
- the existing routes give the same responses as before the wiring.

## Verification for every pass

From your worktree root, each with a 120000 ms timeout:
- `mkdir -p .tmp/lane-p && TMPDIR="$PWD/.tmp/lane-p" python3 -I -m unittest discover -s tests -t . -p 'test_*.py' -v`
- the same with `/usr/bin/python3`
- `/usr/bin/python3 -I -B -m py_compile skill/scripts/*.py`
- `node --test --test-timeout=120000 tests/js/`

Report to `.tmp/lane-p/report-<pass>.md` (for example `report-lp1.md`) with the AGENTS.md §6 template. Name any item you could not test automatically; the lead does the visual check.
