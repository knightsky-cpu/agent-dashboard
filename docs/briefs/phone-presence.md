# Phone presence · a phone card on the Machines page (owner, 2026-12-07)

Owner: "seeing it as a phone card with no metrics now would be enough … it could be checked via its tailscale". Approved: the hub reads the server's own `tailscale status --json` and keeps only the phone's online state, last-seen time and OS. Phone metrics wait for the native app.

## Pass PH1 (lane PH; full security bar: server code)

Branch `p4/phone-presence` from main. Files:
- `skill/scripts/live.py`, and a new `skill/scripts/presence.py` if that keeps `live.py` small;
- `skill/assets/ops/js/machines.js` and `machines.css`, plus `store.js` or `derive.js` only where a phone must be kept out of agent views;
- `tests/` (Python and `tests/js/`) and `tests/fixtures/` (invented data only).

No route, port, bind, Host or key check changes. The phone's status travels in the existing `/live.json` payload.

1. **Configuration (dashboard.json, never in the repository).**
   - A `machines` entry may carry `"presence": {"tailscale": "<name>"}` and no `collector`.
   - `<name>` must match `[a-z0-9-]{1,63}` (one DNS label, the device's Tailscale machine name). Anything else is refused, and the entry gets status "unknown".
   - `select_machines` already skips entries without a collector; keep that.
   - The configured name never leaves the server. Strip `presence` from the payload, as `collector` is stripped today, and put the computed status there instead (item 3).
2. **The reader.**
   - Only when at least one entry has valid presence configuration, run `tailscale status --json` once per refresh. Use the same binary order as `tailnet_name()`: the macOS app path, then `tailscale`.
   - List-form argv, no shell, a 5 s timeout, at most 4 MiB of output (more is refused), and stdin closed.
   - Parse the JSON. A failed run, a timeout, too much output, invalid JSON or an unexpected shape gives status "unknown" for every phone, and the refresh continues normally.
   - Find the peer whose `DNSName`, with its trailing dot removed, has a first label equal to the configured name, or whose `HostName` lowercased equals it. Exactly one peer must match; zero or more than one gives "unknown". `Self` never counts.
3. **What is kept, and nothing else.** The payload entry gets `presence: {"state": "online"|"offline"|"unknown", "last_seen": <epoch seconds or null>, "os": "iOS"|"Android"|"macOS"|"Linux"|"Windows"|"other"|null, "checked": <epoch seconds>}`.
   - `state` comes from the peer's `Online` boolean; anything that is not a boolean gives "unknown".
   - `last_seen` comes from `LastSeen` (RFC 3339). Go's zero time `0001-01-01T00:00:00Z`, a value that cannot be parsed, a time in the future, or one before 2000 gives null.
   - `os` comes from `OS` through a fixed map; unknown values become "other".
   - No other field of the status output is kept, logged, printed or stored: no IPs, names, keys, tags, user, other peers or Self. An error log line names only the failure kind.
4. **The phone card (Machines page).**
   - A presence entry renders as a compact card: its display name (the entry's existing name field), a phone glyph, and one status line:
     - "Online";
     - "Offline · last seen 12 min ago";
     - "Offline";
     - "Status unknown".
   - It also shows the OS label.
   - No metrics rows, agent count, stale styling, pulse or details toggle.
   - Taps do nothing, or open a small card with the same lines through the shared inspector, top-centre. Choose the simpler and state it.
   - It sorts after the lab machines.
5. **Kept out elsewhere.** Presence entries never appear on Graph (Holo machine buttons, Ring arcs), the Pipeline Board rows, the header's agent or stale counts, or the Run Log. They have no agents and no host.

**Tests (RED first).**
- The reader, with a fake runner and invented status JSON:
  - online, offline with last seen, offline with zero time, missing fields, wrong types;
  - two matching peers, no match, a match only on `Self`, a name that is invalid in config;
  - non-JSON, over 4 MiB, a timeout, the binary missing.
  - Assert that the payload carries exactly the four fields.
  - A canary: invented IPs, keys, other peer names and a user email in the fake output never appear in the payload, the page or the logs.
  - The configured name never appears in the payload.
  - No run when nothing is configured.
- The card: each status line, the relative time, the OS label, escaping, sorting after machines, and absence from Graph, Board and header counts.
- Geometry at 382 × 562, 669 × 951, 786 × 669 and 1440 × 900.
- Python 3.9 syntax. Tests never run the real `tailscale`.

Run your own condition sweep on the reader and the payload filter: drop or negate each check and flip each boundary. List every mutant as killed or equivalent with a reason. The lead checks the card in the Duo simulator before review.

Report to `.tmp/lane-ph/report-ph1.md`.

**After merge (lead, with the owner):** add the phone's entry to the server's `dashboard.json` on the Delta. The lead shows the owner the exact entry first.

**PH1 stop 1 resolution (lead, 2026-12-07).** The builder was right: `snapshot.collect` probes an entry with no `host` as `"local"`. No change to `snapshot.py` is needed. A presence entry must set `"host": "none"`, which `probe()` already skips, as well as having no `collector`.
- `presence` is honoured only on an entry that has both. On any other entry it is ignored, and one startup log line names the entry's id and the reason, nothing else.
- Test it: a presence entry with `"host": "none"` is never probed, which you assert with a recording probe. An entry with `presence` but a real host is probed as before and gets no presence status.
- The non-interactive card (no tap action) is accepted.

## Pass PH1b · last-seen times parse on Python 3.9 (lane PH; full bar)

Base PH1 as committed (`f7598da`). Files: `skill/scripts/presence.py` and `tests/test_presence.py`. The lead's run on `/usr/bin/python3` 3.9.6 fails `test_last_seen_strict_rfc3339_and_boundaries` (`2027-01-15T10:39:59.5Z` gives None).
- **Cause:** `datetime.fromisoformat` before 3.11 accepts only 3 or 6 fraction digits. Tailscale writes Go's RFC 3339 nano time, which has 1 to 9 fraction digits with trailing zeros trimmed, so on 3.9 and 3.10 a real "last seen" becomes null.
- **Fix:**
  - Normalise the fraction to exactly 6 digits (truncate past 6, pad below) before parsing, as `accounts_feed.py` already does for its timestamps. Reuse that helper if it fits.
  - The strict RFC 3339 shape check stays first.
- **Tests:** RED on 3.9 first. Cover fractions of 1, 3, 6, 7 and 9 digits with `Z` and with an offset. Both interpreters must give the same epoch (to the microsecond) for each. Run the Python suite on `python3` and on a 3.9 interpreter if your machine has one; otherwise say so.

Report to `.tmp/lane-ph/report-ph1b.md`.

## Pass PH1c · review 110's findings (lane PH; full bar)

Base PH1b as committed (`594ccb7`), rebased on main. Review 110 failed PH1 and PH1b. Its scripts are in `.tmp/lane-ph/evidence/review-110/`:
- `run_mutants_py.py` and `run_mutants_js.mjs` hold the exact mutants;
- `verify_findings.py` and `verify_security.py` hold the reproductions.

Files: those of PH1, plus `skill/scripts/build.py` and `skill/assets/template.html` (for F6 and F7 only), and their tests. Production fixes need RED first and the six questions.

**Production fixes (blocking):**
1. **F6.** `build.py` must never write a `presence` configuration, nor the configured Tailscale name, into the HTML it builds.
   - Strip `presence` from presence entries exactly as `live.py` does.
   - A presence entry in a static build carries no status at all; the static page shows no phone card.
   - Add a regression test that plants a canary name and asserts it appears in no output file.
2. **F7.** The classic `/` page (`template.html`) must not break when `machines` holds a presence entry without `agents`.
   - Skip presence entries everywhere the template walks machines.
   - Test that `/` renders with a presence entry present.
3. **F9.** In `run_status`, always close the stdout pipe, even when `kill` or the reaping `wait` raises (a nested try/finally).

**Tests that must fail on the named mutants (blocking):**

4. **F1 (M23).** Output of exactly 4 MiB is accepted, and one byte more raises the limit and is never silently truncated. Use a real child process writing the bytes, with a small cap through the parameter.
5. **F2 (M28, M28b, M15, M15b).** The 5-second limit is a single total deadline across reading and waiting. A real child that writes, closes stdout and then sleeps past the remaining budget times out within the deadline plus a small margin. A budget of exactly the limit still succeeds.
6. **F3 (M33, M19).**
   - After a timeout or an output-limit error, the child is killed and reaped, with no zombie left behind (check with `os.waitpid`, or the child's pid no longer existing).
   - With real selectors, an ordinary run succeeds quickly.
7. **F4 (M53).** A valid timestamp followed by anything (`+00:00:30`, trailing text, a trailing newline) gives None.
8. **F5 (M73b).** Deeply nested JSON under the cap gives status "unknown"; the refresh and the other machines stay intact.
9. **F8.** The simulated 3.9 parser also refuses a trailing `Z`, so dropping the `Z` replacement fails (M59).
10. **F10 (J09b, J16, J18, J20).** These page tests must exist:
    - HTML-special characters in a presence id are escaped;
    - clock skew does not show a negative age;
    - exactly 1440 minutes shows "1 d ago";
    - `os: null` shows "OS unknown".
11. **F11:** cover the lowercase `t` mutant (M07), add `flush=True` to the log line, and repaint when an id switches between a lab machine and a presence entry.

Re-run every mutant in review 110's scripts on scratch copies and list each as killed. Report to `.tmp/lane-ph/report-ph1c.md`.

## Pass PH1d · review 115's test gaps (lane PH; full bar; tests only)

Base PH1c as committed (`29b1f24`). Files: `tests/test_presence.py`, `tests/js/ops-presence.test.mjs` and `tests/js/classic-presence.test.mjs` only. Review 115 found the code correct. Its scripts are in `.tmp/lane-ph/evidence/review-115/`; replay every mutant.

1. **F1 (P22):** a tailscale child killed by a signal (negative return code) gives status "unknown". Use a real child that kills itself with SIGTERM or SIGKILL.
2. **F2 (P01):** assert the literal binary order, `/Applications/Tailscale.app/Contents/MacOS/Tailscale` and then `tailscale`, against a constant written in the test, never against `BINARIES` itself.
3. **F3 (J04):** offline with a null `last_seen` renders exactly "Offline", with no " · last seen" suffix. Assert the exact status text.
4. **Minor:**
   - F4 (S09, S12, S13): the presence switch clears pulses, breaks and unknown entries, using a fresh machine that really has a pulse queued;
   - F5 (P103): offsets with hour 09 and 19 are accepted;
   - F6 (P18): the read chunk never exceeds 65536 bytes;
   - F7 (J12a, J12b, F7b): `liveAt` and `checked` differ in the test, and a phone listed before an uncoloured lab machine does not shift the lab machine's colour.

Report to `.tmp/lane-ph/report-ph1d.md`.

## Pass PH2 · the phone card is as wide as a lab card (lane PH; page bar)

Owner, 2026-12-08, with a screenshot of the Machines page on the Duo, unfolded, in portrait (the 669 × 951 layout, two card columns): "why is the phone card so much wider than the other cards?"
- **Cause:** `machines.css` gives `.mc-column.presence-column` `grid-column:1/-1; width:100%; max-width:24rem`. The phone column spans the whole grid row and grows to 24rem, while each lab column is one grid track (narrower than 24rem at that width).
- **Fix:** the phone column is one ordinary grid track, exactly like a lab column. Drop the full-row span and the width cap. It stays last in DOM and keyboard order, after the lab machines, as `stackColumns` already places it. Where the layout has a single card column (the Duo outer screen), it is full width like every other card, as today.
- Nothing else about the card changes: content, colour, no tap action, no metrics.

Base main at the commit named in your start message. Files: `skill/assets/ops/machines.css`, `skill/assets/ops/js/machines.js` only if needed, and `tests/js/ops-presence.test.mjs`.

**Tests (RED first):**
- The presence column rule in `machines.css` sets no `grid-column` span, `width` or `max-width` that differs from `.mc-column`. Read the stylesheet text in the test.
- In each of the four geometry cases (382 × 562, 669 × 951, 786 × 669, 1440 × 900), the phone column is a direct child of the grid and comes after every lab column.
- The existing PH1 card tests still pass unchanged.

The lead checks the real widths in the browser at the four Duo and desktop sizes before review, the 669 × 951 unfolded portrait first. Report to `.tmp/lane-ph/report-ph2.md`.

**PH2 stop 1 resolution (lead, 2026-12-08).** The builder was right: `tests/js/ops-card-geometry.test.mjs` asserts PH1's old full-row rule (`grid-column:1/-1` and explicit width limits) in its four "PH1 presence row and wrapping text fit the Machines grid" cases. Add that file to PH2's allow-list. Change only those four cases so they assert the new rule: the phone column is one grid track with no span or width cap, it comes after every lab column, and its text still wraps inside the card. Every other test in the file stays unchanged, and the whole JS suite must pass.
