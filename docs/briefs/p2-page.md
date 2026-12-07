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
