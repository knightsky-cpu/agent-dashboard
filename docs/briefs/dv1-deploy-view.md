# DV1: deployment compatibility view (owner decision 2026-12-10)

From the external source audit's feature ideas the owner kept two: this view and the attention inbox. The owner: the app is "mostly a visibility layer and light investigation/admin". Purpose: before and after a rollout, see at a glance which code each machine's collector runs and whether it matches the hub's copy, and which Claude, Codex and agy versions each machine runs, so a stale or mixed rollout is obvious. Read-only: no buttons that change anything.

Today `collector.start` carries `version: "1"` (a constant), `python` and `os`; nothing tells the lead or the owner which collector code a machine runs (the lead checks by hashing files over SSH).

## Pass DV1 (collector, hub and page; security bar for the Python, page bar for the page; agy security review)

Files: `skill/scripts/{collector,hub_store,live}.py` (and a small shared helper module under `skill/scripts/` only if both collector and hub need the same code, listed in your report) and their tests; `skill/assets/ops/js/{store,views,machines}.js` or the file that owns the Machines page tabs, a new `skill/assets/ops/js/deploy-view.js`, `skill/assets/ops/*.css` as needed, and their tests. No new route, port, bind, Host or key change.

1. **Collector code fingerprint.** `collector.start` `version` becomes the code fingerprint: the first 12 lowercase hex characters of SHA-256 over, for each Python file the collector runs from its own folder (name the exact set in your report; at least `collector.py`, `account_reader.py`, `accounts_feed.py` and every module they load from that folder), in sorted order, the bytes `<file name>\0<length>\0<content>`. Unreadable files make the fingerprint `"unknown"`. The hub accepts `version` only as 12 lowercase hex, `"unknown"` or the legacy `"1"`; anything else is cleaned away as today.
2. **Hub keeps it per machine.** The hub keeps, per host, the newest `collector.start` (`version`, `python`, `os`, its ingest time) and serves it in `/snapshot` as `hosts[*].collector = {code, python, os, started_at}`.
3. **Harness versions.** The hub keeps, per host and harness (`claude`, `codex`, `agy`), the newest non-empty `version` seen on `session.start` / `session.update` events (the existing cleaned value), with its time, and serves it as `hosts[*].harness = {claude?: {version, seen_at}, codex?: …, agy?: …}`. Kept across restarts like the other per-host state, and never anything else from those events.
4. **The hub's own expectation.** At start the hub computes the same fingerprint over the collector file set in its own `skill/scripts/` (what a rollout would install) and serves `/snapshot` `deploy = {collector_code}`.
5. **The page: Machines › Deploy.** A fourth tab after Overview, Network and Accounts, titled "Deploy". One row per machine in the page's machine order:
   - Collector: "matches" when its code equals `deploy.collector_code`, "differs (abc123def456)" in the warning colour when not, "unknown" when absent or `"unknown"`, "old collector" for the legacy `"1"`; then Python version, OS, and "started <age>".
   - Claude, Codex, agy: the version and "seen <age>", or "—". When two machines run different versions of one harness, mark the older one(s) softly (dim warning), comparing dotted numbers; non-numeric versions are shown as text and not compared.
   - Stale machines dimmed as elsewhere. A one-line summary at the top: "All collectors match the hub" or "N collectors differ".
   - Nothing on it is clickable except the tabs; no data leaves the page; the fingerprint is not secret but shows only its 12 characters.
   - Re-renders through the page's patchHTML without flicker (painter-owned attributes carry `data-anim`, per the no-flicker rule).

Failing tests first: the fingerprint (fixed vector over invented files; order, names and lengths matter; unreadable file gives "unknown"); the hub's acceptance of the three version forms and refusal of others; newest `collector.start` kept and served per host; harness versions kept newest per harness and nothing else kept; `deploy.collector_code` from the hub's own files; the page's matches / differs / unknown / old collector rows, the version comparison and soft marking, the summary line, stale dimming, and no flicker on update. Mutants of every named control (the 12-character cut, the name/length framing, the accepted version forms, newest-wins) must die. Never run the real probe; invented fixtures only. Run JS test files directly; the lead runs the full `node --test` before merge.

Sizes: 786×669, 669×951, 382×562 and 1440×900; the lead checks them visually and on the Duo.

## Lead ruling after the builder's first stop (2026-12-10)

Item 3 uses only the session events the hub already accepts; the event contract does not change. Today that is Claude `session.start` / `session.update` and Codex `session.start` (each with its cleaned `version`); Codex `session.update` and every agy session event are refused upstream and stay refused. So the hub keeps `harness.claude` and `harness.codex` from those accepted events only; agy never gets a version in DV1, and the page shows "—" for agy (and for any harness with no reading). No collector or hook-adapter change for item 3.

## Lead ruling after the builder's second stop (2026-12-10)

1. Add `deploy-view` to `data-modules` in `skill/assets/ops/index.html` (the boot list that `tests/test_ops_routes.py` checks). In scope.
2. The new shared helper `skill/scripts/deploy_code.py` is a collector file. Add it to the collector installed-file list in `docs/p1-design.md` and to the explicit installed set in `tests/test_fix_fc_collectors.py`; change nothing else in them. (The lead's rollout copies it with the other collector files.)
3. The collector never emits an empty or invalid `version`: it sends the 12-hex fingerprint or `"unknown"`, so its own redaction and the hub's strict check agree. Fix that in `collector.py`. Update only the `collector.start` version expectations in `tests/test_fix_fc2c_privacy.py` to the new forms; keep every privacy assertion.

## Pass DV1b: review 227 fixes (after DV1, 2859ceb; security bar for the Python, page bar for the page)

Review 227 (agy) FAILED 2859ceb on two code defects and blocking test gaps. Files: as DV1 with both rulings. Report: `.tmp/rev227.md` in your clone.

1. **D1 (F1): confined, bounded reads.** `deploy_code.collector_code()` hashes only plain file names from its fixed set: no `/`, no `..`, nothing absolute. Each file is opened with `os.open(folder_fd or path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)` (refusing symlinks, including a symlinked file), then checked with `fstat`: it must be `S_ISREG`, at most 1 MiB, and the total at most 8 MiB. It is read in chunks straight into the digest, with no concatenated buffer. Any failure (missing, symlink, FIFO, device, too large, permission, decode) makes the whole fingerprint `"unknown"`, never an exception. Each of the review's reproductions (a) to (e) must fail before and pass after, with no hang: tests use a FIFO, a symlink out of the folder, a symlink to a device, an oversize sparse file and traversal names.
2. **D2 (F2): no phone rows.** The Deploy tab lists only lab machines (`state.machines`), never presence-only devices. The summary counts only lab machines: "All collectors match the hub" when all match, "No machines configured." when there are none.
3. **Tests that kill the blocking survivors:** F3/PM35 (an epoch reset on one host leaves another host's projection and watermark untouched, with two hosts); F4/PM16 and PM22 (Unicode digits refused: use `re.ASCII` or an explicit `[0-9a-f]` set and test `"٠…"`); F5/PM39 (a multi-file set where a later file fails gives `"unknown"`); F6/JM03 (when the hub's own `collector_code` is `"unknown"` or absent, rows say "unknown", not "differs").
4. **Minor, also close:** F7 (`.resolve()` on the collector and hub folders, tested); F8 (escaping of the metadata string and `data-deploy-machine`, with an injection test); F9 (a planted `harness.agy` reading is not shown); F10 (`fullmatch`, not `match` with `$`); F11 (the privacy round-trip also checks the `latest_deploy` table); F12 (epoch reset through the puller's two-step flow).

Failing tests first for D1 and D2 (each reproduction must fail before and pass after), then the mutants above.

## Pass DV1c: test portability fix (lead, 2026-12-10; tests only)

`tests/test_collector_deploy.py::test_only_plain_encodable_names_are_opened` creates a file named with an undecodable byte (`\udcff.py`). Linux allows it; macOS (APFS) refuses it with `OSError: [Errno 92] Illegal byte sequence`, so the test errors on the lead's Mac before testing anything. AGENTS.md section 5: tests must not depend on the platform. Change the test so it never needs that file to exist. `collector_code` must refuse the name before any open, so pass the name in the file set and assert `"unknown"` and that nothing was opened, using the same spy or monkeypatch approach the test uses for the other names. Change no production code. Run the full Python suite and the JS suite and give the counts.
