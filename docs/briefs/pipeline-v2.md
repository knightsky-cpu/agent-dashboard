# Pipeline v2: the stage-flow Board and the Activity Spectrum (owner decisions 2026-12-10)

The owner sketched two new Pipeline views and approved both prototypes: the Board ("yes") and the Spectrum ("looks amazing and is exactly what i was imagining"), and asked to build them now, alongside the account work. Prototypes (the visual reference for every detail of look and motion): `.tmp/proto/board.html` and `.tmp/proto/spectrum.html` (copied there by the lead; read-only). Views: "Board, Spectrum only" plus Run Log: the new Board replaces the mission board, Circuit goes (Systems went earlier). Spectrum metric (owner, revised): "what if we reverse this and the height of the peaks is the run log activity and the twinkling points are the different agents?": ridge height = Run Log activity (agent events per minute per machine); twinkling points on the crest = busy agents (one point per busy agent that minute); "no cpu load switched view", CPU stays on the Machines page. The owner wants the graph "living and not dead when im working".

Rules for every pass: cards open at the top centre (owner rule); any attribute a painter sets per frame on patchHTML markup is in `data-anim` (no re-render flicker); reduced motion gives a still frame; works at 382×562, 669×951, 786×669 and 1440×900 and on the Duo; machine colours from the page's palette; an equivalent keyboard list exists for every drawn view (as PW3's Board has).

## Pass PV1: the stage-flow Board (page only; page bar)

Files: `skill/assets/ops/js/{board,pipeline,views,circuit}.js`, `skill/assets/ops/pipeline.css`, their tests under `tests/js/`; delete `circuit.js` and its tests. No server change.

1. **Views.** `PIPELINE_VIEWS` becomes `['board']` for now (SP2 adds `'spectrum'`); the header switch shows Board and Run Log; `#circuit` falls back to Board. Remove Circuit and the mission-board drawing; keep `buildBoard`'s model (machines × stages, waits, off counts) as the data source.
2. **The drawing**, as in the prototype: four stage columns (Plan, Build, Review, Merge) with their icons and dashed guides; one row card per machine (dot, name, "N · M off", up to three role badges from the agents' tags); per machine a glowing line through the stage nodes it has agents in, with travelling pulses on lines whose agents are busy and a dim thin line for an idle machine; a node shows a dot when agents sit at that stage; a waiting agent's node is red with a pulsing ring.
3. **Hand-offs** curve across lanes: an observed hand-off trace that is live (the live graph's trace lifetime) from machine A to machine B draws a curve from A's furthest occupied stage node to B's node for the stage of the receiving agent if known, else B's next stage, and flashes when it arrives. No trace, no curve: never invent hand-offs.
4. **Footer:** "Flow a / b" (busy agents / all agents) with a sparkline of the last 12 readings; "Reviews n" (agents at review); "Blocked n" (waiting agents, red when > 0). Tapping a machine, a node, Reviews or Blocked opens the top-centre card listing those agents (role, lane or worktree, tool, age), like the prototype.
5. Remove the "needs you" rail, branch bays and dry dock from this view (the Machines and Accounts pages and the future attention inbox cover them). Keep the inspector links the old Board offered for an agent in its card.

Failing tests first: the view list and fallback; lines only through occupied stages; pulses only for busy agents; a hand-off curve only from an observed live trace and its endpoints; footer counts; the card's contents for machine, node, Reviews and Blocked; data-anim on painted attributes; the keyboard list. Run JS files directly (`node tests/js/<file>`); the lead runs `node --test`.

## Pass SP1: per-minute busy agents and activity at the hub, served by /rollups (server; security bar; agy review)

Files: `skill/scripts/{hub_store,live,ops_routes}.py` as needed and their tests. `/rollups` is already an approved P4 route (AGENTS.md section 7, second exception): GET only, behind the existing Host and `?k=` checks; no other route, port, bind or check changes.

1. The hub's 60-second rollup gains two numbers per host per minute: `busy` = the mean, over that minute's `host.sample` events, of the number of `procs` groups whose `act` is `"busy"`; `events` = the count of that host's events in the minute whose kind is one of `tool.start, tool.end, turn.start, turn.end, turn.stop, subagent.start, subagent.stop, message.send, approval.wait, task.create, task.done, session.start, session.end, handoff, compaction`. The 900-second rollup carries them too (busy weighted by samples, events summed). Existing rows keep null for the new columns (schema migration in place, no data loss). Lead ruling (SP1 builder's question): a bucket exists when the host has at least one `host.sample` or one counted event in that minute. With samples, `busy` is their mean and `events` the count (0 when none). With counted events but no samples, `busy` is null (unknown, never 0) and `events` the count. With neither, there is no bucket (sparse, as today); the page reads a missing minute as no data.
2. `GET /rollups?since=<epoch seconds>&res=60` returns `{"res":60,"now":…,"hosts":{"<host_id>":{"machine":"<machine id or null>","buckets":[[bucket,busy,events],…]}}}`, oldest first, at most 360 buckets per host (`res=900`: at most 672), only closed buckets; `busy` is a number or null (no samples that minute), `events` an integer; nothing else. Lead ruling (second question): rows saved before this pass (both new columns null) are left out of the response; they carry no activity data. Standing rule for any further edge case in this route's contract: leave data out rather than invent or default it, and record the choice in your report instead of stopping. Bad or missing parameters: 400 with no detail. Bounded work per request.
3. Nothing personal leaves: host ids and machine ids as `/snapshot` already gives them; no agent names, labels or paths.

Failing tests first: both counts from invented samples and events, including empty minutes, minutes with no samples, unknown kinds ignored; migration of an existing database; the route's shape, caps, parameter refusals, Host and key checks; mutants of every bound must die.

## Pass SP2: the Activity Spectrum (page only; page bar; after SP1)

Files: `skill/assets/ops/js/{views,pipeline,feed,store}.js` as needed, a new `spectrum.js`, `skill/assets/ops/pipeline.css`, `skill/assets/ops/index.html` (add `spectrum` to `data-modules`, remove the leftover `circuit`), tests.

1. `PIPELINE_VIEWS` becomes `['board','spectrum']`; the switch shows Board, Spectrum, Run Log.
2. The drawing as in the prototype: five glowing mesh ridges (one per machine, page order back to front as the prototype), floor grid, "TIME →", left legend, event strip. Window: the last 60 minutes.
3. Data: history from `/rollups?res=60` (fetched on open and every 60 s); the live front edge from the store (busy agents from each machine's latest sample, events counted from live agent-action events in the current minute). Ridge height = events per minute, scaled to the busiest machine-minute in the window, with a floor (a minute needs at least 3 events to rise above a low baseline) so stray single events do not become peaks; twinkling points = busy agents: for each minute, one glowing point per busy agent (rounded, capped at 8) placed along that minute of the crest, each twinkling on its own phase. The terrain keeps flowing and twinkling at all times (calm, not frozen, when quiet). A machine whose host is stale is dimmed with "no data since <time>".
4. Tap a legend entry or a ridge: solo it and open the top-centre card with that machine's agents (as the Board's card). The event strip shows the newest events coloured by machine.

Failing tests first: rollup merge with the live edge; height scaling and the floor; points from busy counts and the cap; stale dimming; solo and card; data-anim; reduced motion.

## Pass PV1b: review fixes (after PV1, 0b4f441; page bar)

The lead's Claude review of 0b4f441 FAILED on one code defect. Files: as PV1.

1. **D1 (defect), `board.js` ~330, ~339, ~380:** `.find` is called directly on `querySelectorAll` results. A browser returns a NodeList (no `.find`), so the call throws: with focus in the keyboard list, `render` throws every frame (canvas, summary and card stop updating); closing a card (× or Escape) throws before focus returns to the list and `invalidate` is skipped; refreshing a card while an "Inspect agent" button has focus throws. Spread each result into an array (`[...x.querySelectorAll(...)]`), as the old board and the new Tab trap already do. Regression test: make the fake DOM's `querySelectorAll` return a NodeList-like object without array methods (in `tests/js/board-dom.mjs` or a test-local double) and cover render with focus in the list, closing a card, and refreshing a card with an inspect button focused.
2. **Test gaps (kill these mutants):** M13 (Reviews counts only active agents), M14 (Blocked excludes tool-failure tiles), M21 (the card shows the tool), M7 (no hand-off curve when source and target are the same machine), M24 (Blocked shows red when above 0).
3. **Nit:** `skill/assets/ops/js/main.js` line ~21 comment still says "(#board, #circuit)": update it to the current views (main.js joins this pass's files for that comment only).

Failing test first for D1.

## Pass SP1b: review 220 fixes (after SP1, e72ad44; security bar)

Review 220 (agy) FAILED e72ad44 on one code defect and blocking test gaps. Files: as SP1. Report: `.tmp/rev220.md` in your clone (read-only).

1. **D1 (F1), invented zeros.** `rollup()` counts a sample whose `procs` is `None`, missing or not a list as 0 busy agents. Busy is a mean over only the minute's samples that carry a valid `procs` list (each group's `act == "busy"`); samples without one are left out of the busy mean (they still count for the cpu/mem/load means as today). No valid sample in the minute: `busy` is null. Fix `tests/test_hub_rollups.py:249` (`data={}` must not mean 0) and add the review's reproduction.
2. **Tests that must kill the review's surviving mutants:** F2 (M13: blank parameter values are refused, with the key check on and off); F3 (M30: a `since` at or after the newest closed bucket returns no buckets without querying); F4 (M52, M53: on a Host or key rejection, `activity_rollups` is never called, for valid and invalid queries); F5 (M49, M50: hub-generated kinds such as `gap` and `collector.reset`, and every other non-listed kind, are not counted); F6 (M18, M51: `res` other than exactly 60 or 900, e.g. 120, 300, 0, -60, is refused); F9 (M24: a wrong Host is refused before the key is looked at).
3. **Tighten parsing (F10):** `since` must be canonical non-negative decimal digits (no sign, no leading zeros except "0"), `res` exactly "60" or "900".
4. F7, F8 and F11 are recorded on the hardening list; change them only if a test shows a defect.

Failing tests first for D1 and for item 3.

## Pass SP2b: lead Claude review of SP2 (9eb04d8) fixes (page bar)

The review FAILED 9eb04d8 on one defect a user sees. Files: as SP2. Report: `.tmp/rev-sp2.md` in your clone (read-only copy of the review).

1. **D1: recent minutes drawn as gaps.** The hub writes `/rollups` buckets only at housekeeping (every 600 s, `hub_pull.py`), so the closed minutes since the last housekeeping are never in `/rollups`, and `buildSpectrum` takes store activity only for the current minute. The 1 to 10 minutes behind the live edge are drawn as floor gaps, and after a hub start the whole history is empty for 10 minutes. Lead ruling, within the approved metric (the same per-minute count the hub rolls up): for each machine, a minute in the 60-minute window that `/rollups` does not supply is filled from what the page measured itself.
   - `events`: the summed `state.activity` count of that machine's wires for that minute, only for minutes from the page's first observation of that wire onward (a minute the page did not watch from its start is not invented; keep it a gap). The first observation is the first event the store received for that wire after load or after a store reset (the `/history` backfill counts).
   - `busy`: the store keeps, per wire and per minute (last 60 minutes), the mean count of `act: "busy"` process groups over the `host.sample` readings that carried a valid `procs` list in that minute (the hub's SP1b rule); no valid sample in the minute gives `null`. A filled minute uses it.
   - A `/rollups` bucket always wins over a page-measured one for the same minute.
   - Two wires mapped to one machine sum their events (both for `/rollups` buckets and filled minutes) instead of one overwriting the other; busy takes the sum of the wires' means where both are known, else the known one.
2. **One `/rollups` fetch per open.** The first snapshot moving `storeId` from null (or undefined) to an id is not a store restart; reset history only when a previous non-null id changes (review finding 6).
3. **Colours.** `rgba()` accepts the 3-digit `#abc` form `fmt.hex` allows (review finding 7).
4. **Stale legend label** at 390 px wide: "no data since 02:57 AM" must stay on one line and readable (no ridge drawn over the legend text: give the legend a backing or keep the label from wrapping).
5. **Tests that must kill the review's blocking survivors:** M5/M6 stale dimming reaches the drawing (`ridge.opacity` used, stale rows 0.3); M7 solo dims the other ridges to 0.15; M8 every row is scaled by the shared `model.maxEvents`, not its own maximum; M12 the poller is stopped on destroy and a reply that lands after destroy changes nothing. Also cover, as minor: M9 no strip slide under reduced motion; M10 gaps get no swell at any time; F3 a late rejection after teardown sets nothing; M15 negative or non-finite busy is rejected.

Failing tests first: D1 (rollups up to −10 min plus store counts at −5…−1 give measured heights for −5…−1 and gaps only for unwatched minutes; a rollup bucket wins; a filled minute's busy from samples, null without a valid sample; two wires on one machine sum), the single fetch per open, `#abc` colours, and the mutants above. Run JS test files directly; the lead runs the full `node --test` before merge.

## Pass SP3: the Spectrum streams (owner request 2026-12-10; page-only; page bar; lead Claude review)

The owner, looking at the live Spectrum beside a busy Run Log: "its supposed to flow like a river though and lots of calls are showing up in the run log", "i wanted this to be a stream, even if its heavy like the holo graph while on the page and back to light when viewing the other metrics". Today it is 60 one-minute slices: the ridges step left once a minute and all activity sits in the newest slice, so it barely moves.

Files: `skill/assets/ops/js/{spectrum,store}.js`, `skill/assets/ops/pipeline.css`, and their tests (`tests/js/ops-spectrum*.test.mjs`). No server change, no new route.

1. **Live mode (the default).** The window is the last 10 minutes in 5-second slices (120 per machine), built only from what the page already receives: agent-action events (the same kinds SP1 counts) by ingest time per machine, and the mean busy agents per slice from `host.sample` with a valid `procs` list (the SP1b rule; no valid sample gives no points). Ridge height is events per slice, scaled across machines with a floor of 2 events; twinkling crest points are busy agents (cap 8), as now.
2. **It flows.** The mesh scrolls continuously: each frame shifts by the fraction of a slice that has elapsed (sub-pixel), so the ridges glide left like a river rather than stepping. A new slice enters at the right edge as it begins.
3. **Sparks.** Each new agent-action event (live, not backfilled) spawns a short spark (about 1.2 s) at its machine's right edge that rises into the crest, in the machine's colour; at most 24 sparks alive at once.
4. **Live · 60 min.** A small two-option switch in the Spectrum header; "60 min" is today's SP2 view unchanged (rollups plus the page's own minutes). The choice is kept for the session.
5. **Heavy only while watched.** Full animation (requestAnimationFrame) only while the Spectrum is mounted and the page is visible; it stops when the view changes or the page is hidden, and resumes from the current time. Reduced motion: no scrolling or sparks, one still redraw per second.
6. **Gaps and stale machines** as SP2: no data is no ridge movement (never an invented zero beyond the floor), stale machines dimmed with their stamp. Painter-owned attributes keep `data-anim` (no flicker).

Failing tests first: slice binning (5 s, 120 slices, ingest time, machine mapping, the event kinds), busy per slice (valid samples only), the floor and shared scaling, the sub-pixel scroll offset as a function of time, spark spawn only for live events and the cap, the switch and its default, animation start and stop on mount, view change and visibility, reduced motion, no flicker. Run JS test files directly; the lead runs the full `node --test`.

Sizes: 786×669, 669×951, 382×562 and 1440×900; the lead checks them visually and on the Duo.

## Pass SP3b: the stream moves faster (lead tuning after the visual check, 2026-12-10; page bar)

The lead watched SP3 with live events: bursts travel about 6% of the width in 35 seconds, so a 10-second look still reads as almost still. The owner wants it to "flow like a river when activity fires". Files: as SP3.

1. **Live window:** 90 seconds in 1-second slices (90 per machine). A burst crosses the whole surface in 90 seconds. The label reads "events/s · points: busy agents · live 90 s".
2. **Height:** events per slice, floor of 1 event, shared scaling as before.
3. **Busy points per slice:** the most recent valid `host.sample` busy count taken within the 10 seconds before the slice's end. With no valid sample in that time there are no points (never invented).
4. **Sparks, continuous scroll, the Live · 60 min switch, animation only while watched, reduced motion, no flicker:** unchanged.

Update the SP3 tests to the new constants and add a test for the 10-second busy carry and its expiry. Run JS test files directly; the lead runs the full `node --test`.

## Pass SP3c: review 228 polish (after SP3b, 1563a84; page bar)

Review 228 (Claude Code on the Charlie) found no code defect; it left two blocking test gaps and one behaviour the owner will see on the phone. Files: as SP3. Report: `.tmp/rev228.md` in your clone.

1. **Clock offset (F4).** The live window runs on the page clock while slices use the hub's `ts_ingest`, so a phone a few seconds off draws new events late. The store keeps an estimate of the hub-minus-page clock offset from live events as they arrive (`ts_ingest − local receive time`): the median of the last 32, never from backfilled or replayed events. The live window and scroll use page time plus that offset. With no estimate yet, the offset is 0.
2. **Tests that kill the blocking survivors:** F1/M25 (a frame past a second boundary with no new events rebuilds to the new current slice: no jump back, tested through `mount`); F2/M4 (`liveRidgeHeight(1, 1) === 1`, the floor of 1).
3. **F3:** under reduced motion, soloing or closing a machine repaints the canvas at once (`paintedAt = -Infinity` in `open()` and `close()`, as the mode switch does).
4. **F5:** after the clock steps backwards, stored sparks newer than the new now are dropped, not shown late.
5. **F6 M37:** a test where both wires on one machine have busy agents, proving the counts are summed.

Failing tests first for items 1, 3 and 4 and the two survivors. Run JS test files directly; the lead runs the full `node --test`.
