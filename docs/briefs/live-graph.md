# Live graph (owner decision 2026-12-09)

The owner ran a flood test: 17 Codex writers at once across the lab, each in a tmux session `lab-term-story-<n>`. The collectors reported every writer in their process scans and sent their session and tool events, yet the holo graph showed **no new nodes**: a few existing nodes lit up once and then sat idle. The owner's words: "this is a live activity visualization: new nodes should be appearing, old nodes should be disappearing and traces between machines and agents should be firing in real time".

Cause found by the lead (reproduced in Node with invented data): `matchProcs` (`skill/assets/ops/js/match.js`) lets a recorded agent claim every process whose normalised label **starts with** the agent's key, so a record whose key is a prefix of `labtermstory1` swallows every writer, and their hook events attach to that record's node. Separately, the graph draws every recorded agent whether or not it is doing anything, so idle records clutter it.

Approved: three passes. LG1 is page-only; LG2 and LG3 change the collector, hub and page and get the full security bar.

## Pass LG1: live nodes on the Graph page (page-only)

Files: `skill/assets/ops/**` and `tests/js/**` only. Other pages (Machines, Pipeline, Run Log, Ops) keep their current agent lists and `matchProcs` unchanged.

1. **One live selector for both graph renderers.** The holo view and the ring view on the Graph page build their agents from one shared, pure selector (no DOM), so they always agree. It replaces their direct use of `hookMachines` for node lists. Machine cores (clusters) always stay, even with no live agent.
2. **Exact naming on the graph.** On the graph, a process group belongs to a recorded agent only when its normalised label **equals** one of the record's keys (`match` or `name`, same normalisation as `matchProcs`). Every other process group is its own node, named by its label, with its tool. Hook identities attach to nodes through these graph groups (by pid, as `hookMachines` does), so a writer's events light the writer's own node.
3. **Only active agents are drawn.** A node is *active* when its status is `busy`, `wait` or `review`, or when an event was attributed to it in the last 60 seconds (the same attribution the graph already uses for comets, so `lastObserved`). It is *idle* otherwise (`idle`, `check`, `off`, no status).
   - A node that has been idle for **60 seconds** (owner's value) leaves the graph: it fades out (about 1 second) and is removed, with its labels, info rows and keyboard keys.
   - A node that becomes active appears at once with a fade-in (about 1 second). This includes a hook-only node created by its first event (session or tool), so a new agent appears the moment its first event lands, before the next process scan.
   - When a hook-only node is later matched to its process group, it keeps its place and does not fade out and back in.
   - On page load, an agent counts as active only from evidence in the loaded state (status, or an event in the last 60 seconds by the event's own time); recorded agents with neither are not drawn.
   - Removed nodes leave no cache behind (the existing rule); a node that comes back is a new appearance.
4. **Lists follow the graph.** The holo agent keys (`hv-agent-keys`), the busy/waiting info panel, the machine bar counts ("N agents") and the ring view's lists count and list only drawn nodes. A focused or selected node that leaves the graph clears the focus without errors.
5. **Unchanged:** comets, ribbons and edges keep their current meaning and honesty rules (nothing drawn that was not observed); camera, rotation, stale-host handling, the PG4c `data-anim` rule and the no-flicker rule (any attribute a painter sets per frame on patchHTML markup is listed in `data-anim`).
6. **Timing:** the fade and the 60-second idle clock run from the page's own clock; the renderer must keep animating while a fade is in progress even if no data arrives, and must not repaint the page every frame when nothing is fading.

Failing tests first (invented machines and labels only, for example `alpha`, `lane-1`, `lab-term-story-1`):
- a record keyed `lab` plus five `lab-term-story-*` processes gives six graph nodes (the record only if active) and five inferred writer nodes; `matchProcs` and the Machines page are unchanged;
- an exact label match still names the record's node;
- an idle recorded agent with no recent event is not drawn; a busy one is;
- a node idle for 59 s is drawn, at 60 s it starts fading and is then gone; activity returns it with a fade-in;
- a hook-only node appears on its first event and keeps its slot when its process group arrives;
- the event attributed to a writer refreshes the writer's own node, not a record's;
- agent keys, info rows and machine counts list only drawn nodes; focus clears when its node leaves;
- both renderers use the same selector (same node ids for the same state).

The lead checks visually on the live dashboard with a small burst of agents before merge.

## Pass LG1b: active nodes twinkle (page-only, after LG1)

Owner, 2026-12-09: "can we make it so lit up nodes sort of flicker like stars radiating its light? not obscurely across the whole graph but enough to notice its active".

1. Every **active** node (LG1's definition) on the holo graph shows a soft radiant halo around the node itself, whose brightness and size breathe gently and a little irregularly, like a star twinkling. Each node has its own phase and rhythm (derived from its id, so it is stable and nodes do not pulse in unison). Period roughly 1.5 to 3 seconds; brightness never drops to nothing and never flashes.
2. The halo stays local: at most about twice the node's radius, no rays across the graph, no change to the camera, the background, edges or other nodes. Idle nodes do not twinkle. The halo fades in and out with the node's LG1 fade.
3. This is animation, not re-render: the per-frame values are set by the painter only, listed in `data-anim` where the markup is patchHTML-managed (PG4c rule), and a data refresh never restarts or resets a node's twinkle (no-flicker rule; test it the PG4c way).
4. `prefers-reduced-motion: reduce` shows a steady halo with no twinkle.
5. The renderer animates only while at least one node twinkles or fades; with none, it stops repainting per frame.

Failing tests first: active vs idle halo; stable per-node phase from the id; a refresh does not reset the twinkle; reduced motion gives a steady halo; no per-frame repaint with no active node. The look itself is visual-only; the lead checks it and the owner inspects it in the app.

## Pass LG1c: fixes after review 206 and the lead's visual check (page-only)

Review 206 PASSED LG1+LG1b; the lead's visual check found one defect. Files: as LG1. The review is at `.tmp/lane-lg/review-206.md` in the lane.

1. **Defect (lead):** a record whose name is a prefix of process labels (a record `lab` with writers `lab-term-story-*`) is drawn **busy** on the graph although the graph gives it no process: `graph-live.js` keeps the store's status, which was computed from the prefix-matched processes. On the graph, a record's status must come from its graph-exact process groups (the same `liveStatus` rule the store uses, given those groups), or from its recorded status when it has none. With the writers busy and `lab` recorded idle, `lab` is not drawn.
2. **The 60-second rule, made exact (lead decision within the owner's "60 seconds of idle status"):** a node leaves 60 seconds after its last sign of activity. For a status-driven node that is 60 s after its status stops being busy/wait/review (unchanged). For an event-only node it is 60 s after its last attributed event: it is active (twinkles) until then and starts its 1-second fade at that moment, with no second 60-second wait (review 206 F4). Page load already behaves this way.
3. **F4b:** when activity returns during a fade-out, the node fades back in from its current opacity, with no dip to 0.
4. **F1:** while a node fades out, its next deadline is the fade's end, so under reduced motion the dock does not re-render every few milliseconds.
5. **Test gaps F2, F3, F5:** the fade-in advances without new data (kill M20); slot carry with two or more nodes (kill M8); the halo phase derives from the id (kill M14); list rows ignore the fade under reduced motion (kill M23); and a test for F4b (kill M19).

Failing tests first for 1 to 4; the five mutants must die.

## Pass LG1d: graph status follows the live rule (page-only, after LG1c)

Review 208 PASSED LG1c and raised F1: LG1c item 1 said a record with no exact group uses "its recorded status". Read literally, a record recorded busy/review/wait with no running process is drawn active and twinkling forever, which is the clutter the owner asked to remove. The lead's intent (correcting the brief): on the graph a record's status follows the same rule as `liveStatus` given the graph-exact groups: the recorded status only when the machine has no process data at all; with process data and no exact group the record is not running (off, or idle where `liveStatus` says idle) and is not drawn unless an event makes it active.

1. Implement that rule; tests for busy/review/wait records with process data and no group (not drawn), and with no process data (recorded status, drawn if active), across the tools `liveStatus` distinguishes.
2. Review 208 F3: a node first drawn with an event 59-60 s old must not flash (fade in toward 0.5, then jump to 1 and fade out). When its leaving time is already near, it fades in only to its current leaving opacity and then fades out smoothly; test it.
3. Review 208 F2: make the halo test kill M14 (phase derived from the id, including the secondary wave term).

Failing tests first for 1 and 2. Review is at `.tmp/lane-lg/review-208.md`.

## Pass LG2: faster arrival (collector and server; security bar)

Today a new agent process reaches the page through four 15-second steps in a row: the collector's process scan (`sample_interval` 15, `skill/scripts/collector.py` `DEFAULT_CONFIG`), the hub pull (every 3 s, unchanged), the dashboard's refresh (`EVERY = [15.0]` in `skill/scripts/live.py`, the Delta unit passes no `--every`) and the page's poll (`LIVE_MS = 15000` in `skill/assets/ops/js/feed.js`). A short-lived agent can live and die between scans.

Files: `skill/scripts/collector.py`, `skill/scripts/live.py`, `skill/scripts/snapshot.py` (the probe fallback in `collect`), `skill/scripts/hub_store.py` only if freshness needs it, `skill/assets/ops/js/feed.js`, `skill/assets/ops/js/header.js` and `skill/assets/ops/js/derive.js` (the "every 15 s" and "15-second snapshots" wording), their tests. No route, port, bind, Host or key change.

1. Collector default `sample_interval` becomes **5** seconds. The configured bounds and validation stay; a machine whose config pins its own value keeps it. `vitals_interval` (10) and `adapter_interval` (2) are unchanged.
2. Dashboard refresh default becomes **5** seconds (`EVERY`), still overridable with `--every`.
3. Page `/live.json` poll becomes **5** seconds; the header text and any other user-visible "15 s" wording follow from one constant.
4. Hub freshness and staleness keep working at the new rate: a host is not called stale or its sample not fresh merely because samples come faster, and a stopped collector still turns stale within the same bound as today (check `hub_store.snapshot` and the puller's interval use, and test the boundary).
5. Machines without a collector fall back to the SSH probe in `snapshot.collect`; at 5 s that would run the probe three times as often. Keep the probe fallback at no more than once per 15 seconds per machine (reuse the last probe result in between), with a test.
6. Collector cost: the process scan must not take longer than today per run; do not add work to it. Report how long one fixture scan takes before and after (no real probe).

Failing tests first: the three defaults; header wording from the constant; freshness boundary at 5 s and the unchanged stale bound; probe fallback throttled to 15 s with reuse; a pinned `sample_interval` honoured.

## Pass LG2c: review 205 fixes (after LG2)

Review 205 (FAIL on eff26bf) found one code defect and three test gaps. Files: as LG2, plus `skill/assets/ops/js/store.js`, `skill/SKILL.md` (its "15 seconds" wording only) and their tests.

1. **F1 (defect):** `store.js` hardcodes `OFF = 'Event feed not enabled yet: showing 15-second snapshots'` and writes it to `state.notice` when the collector is off; the dock and ring readout then show 15 seconds while the header says 5. Every user-visible cadence wording must come from the one `LIVE_MS` constant. Update the tests that still assert "15-second".
2. **F2 (surviving mutant):** dropping `key[0] == folder` from the probe-cache eviction survives. Add a test that collecting one dashboard folder leaves another folder's cached entries intact.
3. **F3:** add a test where `snapshot.probe` raises during in-flight sharing and during an expired-entry refresh: the lock is released, the entry is not stamped, the next caller probes again.
4. **F4 (surviving mutant):** a cache **hit** must also return a detached copy; add a test that mutates a hit's result and reads again.
5. **F5:** reset `snapshot._PROBE_CACHE` in the tests' setUp; `skill/SKILL.md` wording follows the 5-second default.

Failing tests first for F1 to F4 (F2 and F4 are mutants that must die).

## Pass LG3: hand-off traces (collector, hub and page; security bar)

Today nothing records that work moved from one machine's agent to another's: when the lead hands a chapter from the Alpha to a writer on the Bravo, the graph has no event to draw. Agent links exist only within one machine (Claude subagent starts and `SendMessage`, Codex subagents).

Runs after LG1/LG1b are merged (it touches the same graph files). Files: a new `skill/scripts/lab_handoff.py`, `skill/scripts/collector.py`, `skill/scripts/hub_store.py`, `skill/scripts/live.py` only if the event list needs it, `skill/assets/ops/js/**` (store, graph-live, holo and ring views), their tests. No route, port, bind, Host or key change; the event travels the existing collector-to-hub path and the existing `/events`, `/snapshot` and `/history` routes.

1. **The command.** `lab_handoff.py --to <machine-id> --label <label>` is run by an orchestrator (a script started by an agent, or the agent itself) on the sending machine. It finds its own topmost agent ancestor (the same rule as the probe's process groups: the highest ancestor whose command is `claude`, `codex` or `agy`), and appends one line to the collector inbox in its own source file: `from_pid` (that ancestor's pid), `from_tool`, `to` (the machine id) and `label`. Nothing else: no prompt, path, command line, text or host name. With no agent ancestor it writes nothing and exits 0 quietly. It never blocks the caller for more than about a second (same append rules as `lab_hook.py`), never raises into the caller, and needs no network.
2. **The collector** reads that source like the hook inboxes, validates every field (machine id `[a-z0-9-]{1,32}`, label with the existing label rule and address filter, tool in claude/codex/agy, pid a positive int), refuses and counts anything else, and emits a `handoff` event through `Spool.emit` and the privacy filter like every other event.
3. **The hub** accepts `handoff` with exactly those fields and types, stores and streams it like other hook events (in `/events`, `/snapshot` and `/history`), and refuses anything else.
4. **The page** draws each `handoff` as it arrives: a trace from the sending node (on the event's machine, the drawn node whose process group or hook identity has `from_pid`) to the receiving node (on machine `to`, the drawn node whose label equals `label` exactly). If the receiving node is not drawn yet, the trace ends at that machine's core; if the sender is not drawn, it starts at its machine's core. The trace travels across the graph once (about 1 to 1.5 seconds) and fades; nothing persistent is left. Both endpoints count as active (LG1) for the 60-second clock. Unknown machines are ignored.
5. **Existing links animate too.** Observed `subagent.start` and `message.send` links fire the same travelling trace when their event arrives, in addition to their current static edge.
6. Honesty rule unchanged: only observed `handoff`, subagent and message events draw traces; nothing is inferred from timing or names.

Failing tests first: the command's ancestor rule, its field set and its quiet no-ancestor exit; collector validation and refusal counting for each field; hub acceptance and refusal; the page's endpoint resolution (sender by pid, receiver by exact label, core fallbacks, unknown machine ignored), one trace per event, and the 60-second activity refresh for both endpoints. Full mutation bar on the command, collector and hub controls.

## Pass LG3b: review 210 fixes (after LG3)

Review 210 (FAIL on 98d06be) found four code defects and five minor findings. The review is at `.tmp/lane-lg3/review-210.md` in the lane: read every finding and its reproduction. Files: as LG3, plus `skill/assets/ops/js/feed.js` and its tests.

1. **F1:** add `handoff` to the page feed's SSE kinds so live hand-offs reach the store and fire their trace (not only after a backfill).
2. **F2:** a `handoff` that is malformed, names an unknown machine, or has left the log must draw nothing at all: no stray machine or agent pulse in either view, and a burst stays bounded. Tests assert the whole `pulseFx` output, not only traces.
3. **F3:** a `handoff` reported by a stale host (at or after its stale boundary) refreshes no endpoint's activity clock and draws no trace, whichever side is stale.
4. **F4:** the `handoff` kind is accepted only from the hand-off source: `codex-hook` and `agy-hook` sources keep their existing limit (shared kinds plus `adapter.unsupported`), in both the collector and the hub; move the check before the `handoff` branch and test both adapters at both layers.
5. **F5a:** `lab_handoff.py` identifies agent ancestors by the same command-name rule as the probe (`comm`, basename), not `ucomm`; **F5b** (pid recycling between hops) goes to the hardening list unless a small start-time check fits.
6. **F6 to F9:** kill mutants M6 (`isdecimal` parent check), M14 (`handoff_inbox` state validation), M25 (`adapter.unsupported` allow-list reaching the spool), and M20, M27, M28 (page trace wiring).

Failing tests first for 1 to 5; every listed mutant must die. Full mutation bar.


## Pass LG4: orbital holo graph (page-only, after LG3)

Owner, 2026-12-09, after reviewing a private preview: the machine nodes orbit a central node with a unique colour; each machine's agents orbit it like moons around a planet; the high-dimensional plotting stays; everything orbits one central vertical axis; no rings showing orbital paths; traces stay. "i want the controls exactly as they are now, we are changing the animation to this new orbit and replacing the auto rotate toggle with the orbit toggle button. i dont want to change how the controls already work now though".

Files: `skill/assets/ops/js/holo-layout.js`, `holo-view.js`, `holo-math.js` if needed, `skill/assets/ops/css` for the holo view if needed, and their tests under `tests/js/`. Ring view, other pages and every server file are unchanged.

1. **Lab core.** A central node at the scene centre, on the vertical axis, in its own colour not used by any machine (gold, about `#ffd27a`), labelled "Lab core". It is a visual anchor, not a machine or agent: it is never picked, focused, counted or listed.
2. **Machines orbit the core.** Each machine's cloud centre moves on a horizontal circle around the vertical axis through the core, spaced evenly by its current order, slowly (one revolution in about 90 seconds at the default speed). The existing radius rule for keeping machines apart stays.
3. **Agents orbit their machine like moons.** Each drawn agent circles its machine around a vertical axis through that machine. The existing plotting is kept: height band = stage, distance from the machine = observed idle time (the current rule), size = CPU. Inner moons go round faster than outer ones (period grows with distance). Each agent's starting angle comes from its id (stable across refreshes).
4. **No orbit paths.** No rings, ellipses or trails show the orbits. Remove any existing ring drawn to show placement on the holo view.
5. **Traces stay** and follow the moving nodes: comets from a machine core, LG3 hand-off traces, subagent and message traces; their endpoints are recomputed every frame.
6. **The Orbit toggle replaces Auto rotate** in the same place, with the same button styling and keyboard behaviour. Pressed = orbiting (the default). Off freezes every orbit where it is; twinkle, fades and traces keep running. The camera no longer turns by itself. Under reduced motion the button is disabled and the orbits stay still (as Auto rotate is disabled today). **Pressing Orbit never moves the camera** (owner): today turning Auto rotate on re-fits the overview (`holo-view.js` around line 475, `move(fitOverview(...))`); the Orbit toggle must not do that or anything else to the view: camera position, zoom, angle, focus and fit stay exactly as they were. Test it: press Orbit with a manually moved camera, with a focused machine and in overview, and the camera state is unchanged.
6b. **Show axis toggle (owner addition):** a "Show axis" toggle button beside Orbit, same styling, pressed by default, draws a faint vertical light beam through the Lab core (fading at both ends, as in the preview); off hides it. It is a visual only, never picked. Its state is remembered like the other holo toggles.
7. **Every other control works exactly as now:** camera arrows, zoom +/−, Reset view, Event order, machine keys and focus, drag, pinch and all existing gestures and keyboard shortcuts, labels and the info panel. Touching the camera does not stop the orbit. A focused machine keeps the camera on that machine as it moves.
8. **Live graph rules unchanged** (LG1 to LG3): only active agents drawn, 60-second fades, twinkle, exact grouping; picking, labels and focus follow the moving nodes. No flicker: per-frame values live in the painter, a data refresh never resets orbit angles, fades or twinkle (PG4c rule for any patchHTML markup).
9. **Performance:** the orbit animates only while the page is visible and the toggle is on; a hidden page draws nothing.

Failing tests first: core node present, unique colour, never picked or counted; machine and moon positions as functions of time (angle advances only while orbit is on, stable per id, inner moons faster, stage height and idle distance kept); no ring geometry on the holo view; Orbit button replaces Auto rotate with the same position, pressed state and reduced-motion disable; Show axis toggles the axis beam and is remembered; camera controls and gestures unchanged (existing tests stay green); trace endpoints follow moving nodes; a refresh keeps orbit phase. The look is visual-only; the lead checks it and the owner inspects it in the app. Preview the owner approved: private artifact "Holo graph: orbital system preview".

## Pass LG5: machines drawn as planets (page-only, after LG4)

Owner, 2026-12-09, after watching the flood on LG4: "the agent nodes are not orbiting their respective machine nodes they are just in orbit with the machine nodes around the lab core, i want them to orbit their machines like the machines are planets, the lab core is the sun". Cause (lead): LG4 moves each machine's centre around the Lab core and circles each agent around that centre every 11 to 30 seconds, but the holo view draws nothing at the machine centre, so there is no planet to orbit and the moons read as loose dots drifting round the core. The approved preview drew each machine as a labelled orb. Files: `skill/assets/ops/js/holo-layout.js`, `holo-view.js`, their tests.

1. **Each machine is a planet:** a solid node drawn at its moving centre, in the machine's colour, with a soft glow, clearly larger than any agent node at the same distance (about 1.6 times the largest agent radius in that machine, never smaller than the default agent), labelled with the machine's name just below it, styled like the "Lab core" label but with the text in the machine's own colour (owner), and reserved like the Lab core's label so agent labels do not cover it. It is drawn in depth order with the moons, so a moon passes in front of and behind its planet as it goes round.
2. **Moons orbit their planet visibly:** the agent's orbit radius never falls inside the planet (keep the idle-distance rule, with the planet's radius plus a small margin as the floor). Stage heights stay; the orbit is around the vertical axis through the planet.
3. **A stale machine's planet** is drawn cold and dim (as stale clouds are today), with its name; it keeps orbiting with the rest (LG4 F4).
4. **No new interaction:** planets are not picked, focused or listed by tapping; every control, gesture and key works exactly as now (owner rule). Machine comets and hand-off fallbacks that end at "the machine core" now visibly start or end at the planet.
5. **No rings or orbit paths** (unchanged). No flicker: planet geometry is painter-owned, and a refresh never moves a planet or resets an orbit.

Failing tests first: a planet per machine at its centre, in its colour, larger than its agents, labelled, never in the pick list; moons never inside their planet; depth ordering of planet and moons; stale planets dim; hand-off fallback and comet endpoints at the planet. The look is visual-only; the lead checks it and the owner inspects it in the app.
