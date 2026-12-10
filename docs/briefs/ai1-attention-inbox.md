# AI1: attention inbox, read-only (owner decision 2026-12-10; absorbs audit finding D1)

The owner kept the attention inbox from the audit's feature ideas, scoped as a read-only "while you were away" glance: approvals asked, failures, finished or stalled work; dismissable; **no action buttons** (the owner acts in the Claude, Codex and agy apps, which already notify the phone, laptop and watch). The owner: the app is "mostly a visibility layer and light investigation/admin".

Audit finding D1 (verified by the lead's reviewers): a fresh page backfills only the newest 400 event ids from `/history` (`feed.js` `BACKFILL`), and host vitals and samples use ids too, so an `approval.wait` older than a few minutes falls out of that window and the agent stops showing "Waiting for approval" after a reload. The inbox fixes it at the hub.

## Pass AI1 (hub and page; security bar for the Python, page bar for the page; agy security review)

Files: `skill/scripts/{hub_store,live}.py` and their tests; `skill/assets/ops/js/{store,header}.js`, a new `skill/assets/ops/js/inbox.js`, `skill/assets/ops/*.css` as needed, and their tests. No new route, port, bind, Host or key change.

1. **The hub keeps attention events.** In `/snapshot`, a top-level `attention` list: the stored envelopes (as `/history` serves them, cleaned the same way) of kinds `approval.wait`, `turn.stop` with `ok: false`, `task.done` and `session.end`, from the last 24 hours by ingest time, newest first, at most 200. Plus `attention_closers`: for each `approval.wait` in that list, the newest later event of the same host, harness and session (and `agent_id` when present) whose kind closes a wait in the page store today (`CLOSE_WAIT` in `store.js`: every hook kind but `approval.wait`, plus `session.end`), as `{wait_id, closer_id, closer_ts}`, or none. The query is bounded and indexed (no full table scan per snapshot); state the index in your report.
2. **D1: waits survive the backfill window.** The page store merges `attention` and `attention_closers` from every `/snapshot` into its existing wait logic, so an agent waiting for approval shows "Waiting for approval" after a reload however many vitals ids came since, and stops when a closer exists (from the snapshot or live). Existing live behaviour unchanged.
3. **The inbox (page).** A header button on the right, "Inbox", with a count of items not dismissed (no count when zero), on every page that shows the header. It opens a card at the top centre (owner rule) titled "While you were away", grouped:
   - **Waiting for approval**: open waits (no closer), oldest first, each "<machine> · <agent label> · <tool or 'approval'> · waiting <age>"; a wait open more than 10 minutes is marked "stalled".
   - **Stopped with an error**: `turn.stop` `ok: false`, "<machine> · <agent label> · <error type> · <age>".
   - **Finished**: `task.done` and `session.end`, "<machine> · <agent label> · finished · <age>".
   Labels come from the store's existing agent naming; never raw session ids, prompts, tool input or any free text beyond the cleaned kind fields. Each row has "Dismiss" and the card has "Dismiss all"; dismissed event ids are kept in `localStorage` (bounded to 500, oldest dropped) and survive reloads. An answered wait leaves the list by itself. Nothing else is clickable; no action is ever sent anywhere.
   - Keyboard: the card is a dialog with focus moved in and returned on close; Escape closes. Reduced motion respected. Re-renders without flicker (`data-anim` rule).

Failing tests first: hub: the kinds kept and refused (including `turn.stop` with `ok: true`), the 24-hour window, the 200 cap, newest first, closers matched by host, harness, session and agent and never across sessions, the bounded query; page: a reload with more than 400 vitals ids after a wait still shows "Waiting for approval" (the D1 reproduction must fail before the fix), a closer clears it, the three groups and their wording, stalled after 10 minutes, the count, dismiss and dismiss all persisting and bounded, no free text, dialog focus and Escape, no flicker. Mutants of every named control (the kind set, `ok: false`, the window, the cap, closer matching) must die. Never run the real probe; invented fixtures only. Run JS test files directly; the lead runs the full `node --test` before merge.

Sizes: 786×669, 669×951, 382×562 and 1440×900; the lead checks them visually and on the Duo.

## Lead ruling after the builder's first stop (2026-12-10)

1. Add `inbox` to `data-modules` in `skill/assets/ops/index.html` (the boot list; `tests/test_ops_routes.py` checks every module is listed). That one line is in scope.
2. The new `attention` and `attention_closers` snapshot fields change the exact shapes existing tests pin. Update those expectations in `tests/test_hub_store.py` (and any other test that pins the snapshot's exact keys) to include the new fields; change nothing else in them, and say which assertions changed.

## Pass AI1b: review 226 fixes (after AI1, 3cb40d6; security bar for the Python, page bar for the page)

Review 226 (agy) FAILED 3cb40d6 on four code defects and blocking test gaps. Files: as AI1 (with the first ruling). Report: `.tmp/rev226.md` in your clone (read-only copy).

1. **D1 (F1): snapshot attention must not rebuild agents.** Snapshot `attention` feeds only two things: the inbox list, and **open** waits.
   - An `approval.wait` with no valid closer (item 2) restores "Waiting for approval" on its agent. If no live or hook agent exists, it becomes the wait-only entry today's live path makes for an open wait.
   - Closed waits, `task.done`, `turn.stop` and `session.end` from the snapshot never create hook agents, never change `lastTurnResult`, never count in the header's agents, and never go through `replayHooks` as log events.
   - A new wait's `since` is its own time, never an older closed wait's.
   - Each of the review's three reproductions must fail before and pass after.
2. **D2 (F2): closers must be later in time, not just later by id.**
   - The hub picks a closer only when `id > wait.id` and `ts_host >= wait.ts_host`.
   - The page accepts a snapshot closer only when `closer_id > wait_id` and `closer_ts >= the wait's ts`, the same rule as live `later()`.
   - Reproduction: a `tool.end` older in time but higher in id must not close the wait, live or after a snapshot.
3. **D3 (F3): one closing rule, everywhere.** The hub's closer query and the page's `attentionCloses` follow exactly the scope `replayHooks` uses:
   - `session.end` closes every wait of that host, harness and session, whatever its `agent_id`;
   - a child's `subagent.start` or `subagent.stop` closes the parent's wait;
   - every other `CLOSE_WAIT` kind closes waits with the same `agent_id` (or both empty).

   Write the rule once on the page and use it in live replay, snapshot merge and the inbox. In the hub, document the matching rule beside the query.
4. **D4 (F5): presence machines.** When a machine becomes presence-only, its attention items, seed ids and closers are dropped with the rest of its state, and none of them is re-applied.
5. **Tests that must kill the blocking survivors:**
   - F4: M24/M25 (closer kinds: a session-scoped non-closer kind such as `compaction` or `session.update` must not close); M28 (closers only for `approval.wait`); M29 (harness isolation, with matching `agent_id` so harness is the only difference); M10 (the window's upper bound).
   - F6: JM06 (a closer from another host), JM01 (`turn.stop` with `ok: true` never listed), JM04 (an older or equal snapshot closer id refused), JM10 (24-hour expiry in the inbox), JM12 (the stored dismissal list is at most 500 when written).
6. **Minor, also fix:**
   - F7: the Inbox button is visible at 382 px on `/ops` even when the accounts slot is empty, and on wide strips the clock stays grouped at the right (one `margin-left:auto`).
   - F8: tests for the `tool_name` and `error_type` cleaning and the live out-of-order closer; check `provenance === 'observed'` in `attentionCloses` as `replayHooks` does.
   - F9: drop the unused `body` from the closer query.

Failing tests first for D1 to D4 (each reproduction in the review must fail before and pass after), then the mutants above.
