# Live context per session, and the leftover "until P2" wording (owner decision 2026-12-09)

The owner saw "not available until P2" on Accounts › Context per session for Claude and agy, after P2 (the hook adapters) shipped on 2026-12-07. Several "until P2" labels were never updated. The owner chose option 2: fix the wording everywhere and show real per-session context for Claude.

## Pass LC1 (status-line observer, collector, hub and page; security bar)

Files: `skill/scripts/statusline_observer.py`, `skill/scripts/collector.py`, `skill/scripts/hub_store.py`, `skill/scripts/live.py` only if an event list needs it, `skill/assets/ops/js/{accounts-model,accounts-panel,derive,dock,holo-view,ring-view,store,legend,panels,inspector,feed}.js` as needed (feed.js: the live SSE kinds must include `context.reading`, as LG3 did for `handoff`), `skill/SKILL.md` only for wording, and their tests. No route, port, bind, Host or key change.

Source (Claude Code docs, "Customize your status line", fetched 2026-12-09): the JSON Claude Code passes to the status-line command has top-level `session_id` (unique session identifier) and a `context_window` object with `used_percentage` (percent of context used; can be null early in a session; measured against the auto-compact window, or `context_window_size` when auto-compact is off), `remaining_percentage`, `context_window_size` (tokens), `total_input_tokens` (tokens from the most recent response; 0 before the first response) and `current_usage` (object or null). The observer already reads this same payload for `rate_limits`.

1. **Observer.** For Claude, besides the existing account reading, record one context reading per session: `harness` "claude", `session_id` (the existing id rule and address filter), `used_percent` (from `used_percentage` when it is a finite number 0 to 100; otherwise, when `total_input_tokens` > 0 and `context_window_size` > 0, `total_input_tokens * 100 / context_window_size`, capped at 100; otherwise record nothing) and `window` (`context_window_size` when a positive integer). Nothing else from the payload: no model, cwd, transcript path, workspace, cost or text. Throttle per session: write only when the percent moved by at least 1 point or 60 seconds have passed, using a small locked per-session cache under the observer home (the same safety rules as the existing account cache). It stays silent, never blocks or fails the user's own status line, and keeps the owner's status-line output exactly as it was.
2. **Collector.** Read the context source like the other observer inboxes; validate every field; refuse and count anything else; emit a `context.reading` event through `Spool.emit` and the privacy filter. Only the context source may emit it (hook sources keep their existing kind limits).
3. **Hub.** Accept `context.reading` with exactly those fields and types; store and stream it like other events.
4. **Page, Accounts › Context per session.** Claude rows come from the newest `context.reading` per session: machine, a short session label (as Codex rows show it), and the percent (no "≈", it is Claude's own figure; "≈" only when computed from tokens). Newest first; a session leaves the list on the same lifetime rule as Codex sessions. With no Claude reading yet: "No Claude context reading yet". agy: its status line documents no context field we read, so its row says "agy does not report context" (not "until P2").
5. **Every leftover "until P2"** becomes true wording: the dock's "hand-offs in flight" shows the count of hand-off traces currently travelling (0 when none); the Holo key's "no links until P2" and the Ring key's "no chords until P2" describe what is drawn now (hand-off, subagent and message traces). Search the page for any other "P2" text the user can see and fix it the same way. Known (builder stop, lead added the files): `legend.js` (traffic and chords), `panels.js` ("Codex only until P2"), `inspector.js` (links, model, worktree, context). Where the data now exists, say what is shown; where it still does not (for example a model name no harness reports), say "not reported", never a future phase.

Failing tests first: the observer's field set, percent rule (used_percentage, the token fallback, nothing when neither), throttle and silence on bad input; collector validation, refusal counting and source-only acceptance; hub acceptance and refusal; the page rows (newest per session, expiry, labels, the computed "≈" case, the empty text, agy wording); the dock count; no "until P2" text left. Full mutation bar on the observer, collector and hub controls.

## Pass LC1b: review 214 fixes (after LC1)

Review 214 (FAIL on ff644ea) found two code defects and seven minor findings; the review is at `.tmp/lane-lc1/review-214.md` in the lane: read every finding and its reproduction. Files: as LC1.

1. **F1:** `window` has no upper bound in the observer, collector or hub, so a huge value makes the hub refuse the event and the observer drop a valid percentage. Give `window` one shared sane bound (a positive integer no larger than 10,000,000 tokens) at all three layers; an out-of-range `window` is left out of the reading (the percent still goes), never a reason to drop the reading.
2. **F2:** `/ops` "Tokens & context" (`panels.js` `contextHTML`) renders each live Claude row as an unlabelled placeholder with no machine and no gauge, and the list is uncapped. Render Claude rows like Codex rows (machine, short session label, gauge, percent; "≈" only for the token fallback), capped to the same number of rows as Codex, newest first.
3. **F3:** guard the observer's `lab_address` import as the hook scripts do (fail closed and silent: no context or account reading, and the owner's status-line output unchanged).
4. **F4 to F7:** kill mutants M10 (`O_NOFOLLOW` on the context cache, with a 0600 symlink target), M15 (`context_inbox` state validation), M18 (`context-statusline` in the hub's `adapter.unsupported` allow-list) and M24, M25 (cache not updated when the append fails; the fallback append).
5. **F8 and F9:** guard `p &&` in `dock.js` pulse filtering; deterministic machine and session tie-break for Claude context rows.

Failing tests first for 1 to 3; every listed mutant must die. Full mutation bar.

## Pass LC1c: review 215 fixes (after LC1b)

Review 215 (FAIL on 7a2c0af) passed every server-side fix and found one page defect; the review is at `.tmp/lane-lc1/review-215.md` in the lane. Files: as LC1.

1. **F1 (defect):** Claude context rows reach `panels.js` `contextHTML` with the machine's display name where the panel indexes machines by id, so Claude rows lose their machine colour, and a machine named like another machine's id is shown as the wrong machine. Carry the machine **id** on every context row (Claude and Codex alike) from the store and accounts model, and resolve name and colour from the id at render time; test with machines whose names collide with other ids.
2. **F2 to F7:** kill mutants N13 (hub `_INTEGER_TOO_LONG` window exemption only for `context.reading`), N32 (placeholder loop duplicating live Claude rows), N22 (hot class at 80%), N30 (escaping the session label), N26 (collector `_context_data` copying, not mutating, the caller's dict); tie-break Claude rows by machine name then session id with a stable comparison (F5); F7 is a nit, leave it unless trivial.

Failing tests first for 1; every listed mutant must die. Full mutation bar on the hub and collector controls.
