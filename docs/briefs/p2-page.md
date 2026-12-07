# P2b · the page shows live hook events (lane P2b, Bravo; lead, 2026-12-07)

Owner, 2026-12-07: finish live hooks, the installs and P2b; the Run Log scroll fix waits for the native app. The hub already accepts the hook kinds (lane K merged; Codex and agy follow in K2). Today the page ignores them: `feed.js` listens only to the P1 kinds, `store.js` keeps `edges: []`, and Holo, the dock, the legend and the panels all say "no links in P1". P2b makes the page show what the hooks report, honestly and metadata only.

Branch `p2/page`, base main as the lead names it. Built on the Bravo in a lane clone, work left uncommitted. Read first: `docs/p2-design.md` (D8 metadata only, the kinds table, "Every hook event also carries", P2b in Phases, D9 and D10), `docs/p1-design.md` sections 4 to 7 (the feed contract), `docs/briefs/p2-adapters.md` (the shared contract for Codex and agy), `docs/p4-design.md` (the page and Holo), and the page code under `skill/assets/ops/` with its tests under `tests/js/`.

## Items

1. **The feed hears the new kinds (blocking).** `tool.start`, `tool.end`, `subagent.start`, `subagent.stop`, `message.send`, `approval.wait`, `task.create`, `task.done`, `turn.stop`, from every harness (`claude`, `codex`, `agy`). First confirm from `skill/scripts/live.py` and `hub_store.py`, and from their tests, that the hub sends each as `event: <kind>` on `/events` and includes them in `/snapshot` and `/history`. If the hub does not, **stop and report**: the server is out of this lane.
2. **The store builds the P2 state (blocking).** From those events only, never from guesses:
   - `edges`: `delegate` from a sub-agent start (parent to child) and `message` from a hand-off (sender to recipient identifier), each with its first and last time and its provenance (`observed`); an edge ends with the sub-agent stop or ages out by a stated rule;
   - per agent: the current tool (name only) while a `tool.start` has no matching `tool.end`, the last tool outcome (`ok`), waiting for approval while an `approval.wait` is open, and the last turn result (`ok`, or `unknown` for a Codex turn whose Stop never came, D9);
   - tasks: created and done, by id only.
   Bounded like the existing logs; identical results after a reset or a snapshot reload; the `lab` fields shown as declared, never as observed.
3. **The page shows it (blocking).**
   - **Holo:** real agent-to-agent trails along edges (delegate and message styled differently), comets on hand-offs, and the "Links" switch only when edges exist. Keep LH3's rules: hidden Holo folds only, an off-screen stage stops drawing only.
   - **Ring:** the same edges, in its own style.
   - **Pipeline and agent cards:** the current tool, waiting for approval, and the last turn result.
   - **Run Log:** one row per hook event, with its harness and kind, and no content.
   - **Counters, legend and notes:** "waiting" counts approval waits; the "no links in P1" wording goes once edges exist, and stays when there are none.
4. **Honesty (blocking).** Nothing is drawn that the events do not show. An inferred agent stays marked inferred. A missing field stays missing. A Codex turn without a Stop is shown as unknown, never as done or failed.

## Tests and rules

- RED first for every behaviour. Synthetic events only, with invented names (`alpha`, `lane-1`). Every new control gets a test that fails when it is broken: list them in the report with their mutants. Run the full Node suite and the Python suite on both interpreters you have.
- **Memory rule:** run every node command as `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time, mutants one after another.
- Files: `skill/assets/ops/` (JS and CSS) and `tests/js/`. Never change `live.py`, `hub_store.py`, routes, ports or host checks. The lead does the browser check at the Duo sizes before review.

## P2b stop 1, lead resolution (2026-12-07)

The builder stopped correctly at item 1. Findings: on main the hub accepts hook events from `claude` only (Codex and agy acceptance arrives with K2, under review), and `/snapshot` carries no hook state, while `/events` sends every stored kind by name and `/history` returns stored events. Resolution, no server change:
- **Harness is generic on the page.** Build and test the page for `claude`, `codex` and `agy` events alike, from synthetic events. Do not depend on the hub accepting Codex or agy today; the page simply shows whatever arrives.
- **State after a reload comes from history.** The store rebuilds edges, current tools, approval waits, task and turn state by replaying the events it receives from `/history` and then `/events`, the same way the existing logs rebuild. Nothing is read from `/snapshot` for hook state. State older than the history window is not shown; say so in the page's own notes where it matters (for example, an edge whose start is older than the history window is not drawn).
- Item 1 is now: confirm the hub sends each hook kind by name on `/events` and in `/history` (it does, generically), and pin that assumption with a page-side test using the real event names.

## P2b stop 2, lead resolution (2026-12-07)

When an approval wait closes. An `approval.wait` opens a wait for its session and agent (and tool, when named). It closes at the first later event from the same session and agent that shows the harness moved on: `tool.start`, `tool.end` (approved or denied: a denied tool reports `ok: false`), `turn.stop`, `subagent.start`, `subagent.stop`, `message.send`, `task.create`, `task.done`, or the session's end (`session.end`). A second `approval.wait` keeps the wait open and updates its tool. Nothing closes it by time alone; if no event ever follows, the wait stays open and the card shows how long it has waited. A history window that starts after the wait opened shows no wait, as with edges. Test each closing kind and the stays-open case.

Report to `.tmp/lane-p2b/report-p2b.md`.

## Pass P2c · P2b fixes from review 80 and the lead cross-check (lane P2b, Bravo; lead, 2026-12-07)

Base P2b as committed (defbf5a, rebased on main; the lead names the hash). Evidence: `.tmp/lane-p2b/evidence/agy-80.md` (review 80, FAIL: F1 to F22) and `.tmp/lane-p2b/evidence/xcheck-p2b.json` (lead cross-check: S1 to S8, M1 to M13; each finding names its repro probe). Read both in full: every blocking item there is in scope, by its id, even where this list groups it. Production fixes are authorized for items 1 to 7; answer the six questions for each, RED first. Same files as P2b.

1. **Sub-agents keep their own card (F1, S4, M12).** A scope that carries an `agent_id` (a sub-agent) never joins a process card by `hook_pid`: Claude sends the session's process id on every event, so the child would collapse onto its parent. Only the root scope (no `agent_id`) may join a card, by an exact, unique pid (F12, S7). A sub-agent is drawn as its own observed identifier, linked by its delegate edge.
2. **Notes describe what is drawn (F2, M12, M8, M10).** The dock, legend, dispatch note, Ring key, link note and centre readout use the same mapped, drawn edges as Holo and Ring, never the raw `state.edges` count. Mounted views update when edges arrive or leave, not only the pure HTML builders.
3. **Event order keeps its warning (F3).** Whenever "Event order" is on, its ribbons carry "event order, not a message between agents" (docs/p4-design.md §10), whether or not hook edges exist.
4. **The parent's wait closes when it moves on (S1).** A `subagent.start` or `subagent.stop` closes the wait of the parent scope that started it (for Claude, the scope without `agent_id` in that session; for agy, the `parent` session), as stop 2 intends. Test the real order: parent `tool.start`, parent `approval.wait`, `subagent.start` child.
5. **Out-of-order arrival is paired by id (S2).** Hook lines can reach the hub out of order. Within the window, remember what already ended: a `tool.end` before its `tool.start` (same `tool_use_id`) leaves no open tool; a `subagent.stop` before its start draws no edge; a `task.done` before its `task.create` stays done; an `approval.wait` older (by its own `ts`) than a later closing event of the same scope does not open. Live and history replay give identical results.
6. **An ended session runs nothing (S6).** `session.end` clears that session's open tools and current-tool lines.
7. **Small fixes:** an empty allowed `lab` object is not attached and no blank "Declared lab" row appears (F19); `#dkDesc` keeps its full text (F20, M7); the inspector shows a hook task id once (F22).
8. **Every named control fails a test (F4 to F18, F21, M1 to M11).** Each surviving mutant listed in the two reports gets a behaviour test that kills it, including inspector escaping, the harness, `lab` and trigger allow-lists, simultaneous open tools ended in either order, the D9 `unknown` resets and their rendering, the history heartbeat replay and the 400/401 boundary, self-loop and ambiguity guards, recipient-is-session, parent pid on agy sub-agents, inferred and stale comets, Links off with motion on, stale dimming, Ring readouts and keys, the mounted pipeline clock and inferred waits. Mutants the reports mark equivalent (M13, M03) need only a line saying why.

**Lead ruling on S5 (the window).** Stop 1 wins: hook state comes from the newest history window, so a wait or edge older than that window is not shown, after a reload or live. It is not "closing by time": the page simply cannot see it. Where a card or a link note would otherwise be silent, say that older state is outside the history window. S8 (hook-only card names shifting at the window edge) is a nit: fix it only if item 1 makes it free.

Tests and rules as in P2b, including the memory rule. The lead does the browser check at the Duo sizes before review. Report to `.tmp/lane-p2b/report-p2c.md`.

## Pass P2d · P2c fixes from review 83 (lane P2b, Charlie; lead, 2026-12-07)

Base P2c as committed (34873f2, rebased on main; the lead names the hash). Evidence: `.tmp/lane-p2b/evidence/agy-83.md` (review 83: FAIL; every review 80 blocker is now killed; scope and privacy clean). Production fixes are authorized for items 1 to 3; answer the six questions, RED first. Same files as P2b.

1. **agy sub-agents keep their own card (F1).** An agy child session (`subagent.start` with `parent`, and later events whose `session_id` is the child's, with no `agent_id`) is a sub-agent scope: it never takes a card by `hook_pid`, exactly like a Claude scope with `agent_id`. Mark child scopes from the `subagent.*` event so the rule holds when `actorId` is empty. Test with the agy shapes from `docs/briefs/p2-adapters.md`.
2. **The inspector's link note uses drawn edges (F2, F3, F5).** `inspector.js` `linksBlock` reads the drawn hook edges, never raw `state.edges`; tests render the mounted Ring (key and link note) and the dock subtitle in Ring mode with raw edges present but none drawn.
3. **The pop-out shows how long a wait has lasted (F6).** `pipeline.js` passes `now` to `inspectorHTML`; test the popover path.
4. **Every named control fails a test (F4, F8).** The four out-of-order and ended-session guards (F4 a to d) and the four lower-risk ones (F8 a to d). F9's are equivalent: one line each saying why. F7 (the mounted legend's mode visibility on a hosts-only render): fix it if small, with a test.

Tests and rules as in P2b, including the memory rule. Report to `.tmp/lane-p2b/report-p2d.md`.

## Pass P2e · two card display fixes from the lead's browser check, and review 87's nits (lane P2b, Charlie; lead, 2026-12-07)

Base main as the lead names it (P2b to P2d are merged). Evidence: `.tmp/lane-p2b/evidence/lead-visual.md` (the lead's browser check of P2d) and `.tmp/lane-p2b/evidence/agy-87.md` (review 87: PASS with nits N1 to N3). Production fixes authorized for items 1 and 2. Same files as P2b.

1. **The history-window note only where it helps (L1).** Today every agent card says "Hook state: older state is outside the history window.", even cards with no hook activity. On a live lab that is noise on every card. Remove it from the cards. Keep it in the inspector's hook block and in the link notes, where the S5 ruling needs it.
2. **Readable wait times (L2).** "Waiting for approval: Write · 114391 s" becomes a readable duration: seconds under a minute ("45 s"), then minutes and seconds ("2 m 05 s"), then hours and minutes ("31 h 46 m"), then days and hours ("2 d 4 h"). Use the page's existing duration formatter if one exists (check `fmt.js`), on cards, pop-outs and the inspector alike.
3. **Review 87 nits (N1 to N3), tests only unless trivially safe:** the `d.parent &&` guard in `actorId`, the `subagent.` guard on the pid assignment, and the newest open tool not relying on object key order (keep an explicit order).

RED first; every change gets a test that fails without it. Memory rule as in P2b. Report to `.tmp/lane-p2b/report-p2e.md`.
