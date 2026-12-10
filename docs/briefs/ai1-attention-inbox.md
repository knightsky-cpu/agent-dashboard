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
