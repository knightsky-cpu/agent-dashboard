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
