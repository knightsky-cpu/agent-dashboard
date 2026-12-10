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
2. `GET /rollups?since=<epoch seconds>&res=60` returns `{"res":60,"now":…,"hosts":{"<host_id>":{"machine":"<machine id or null>","buckets":[[bucket,busy,events],…]}}}`, oldest first, at most 360 buckets per host (`res=900`: at most 672), only closed buckets; `busy` is a number or null (no samples that minute), `events` an integer; nothing else. Bad or missing parameters: 400 with no detail. Bounded work per request.
3. Nothing personal leaves: host ids and machine ids as `/snapshot` already gives them; no agent names, labels or paths.

Failing tests first: both counts from invented samples and events, including empty minutes, minutes with no samples, unknown kinds ignored; migration of an existing database; the route's shape, caps, parameter refusals, Host and key checks; mutants of every bound must die.

## Pass SP2: the Activity Spectrum (page only; page bar; after SP1)

Files: `skill/assets/ops/js/{views,pipeline,feed,store}.js` as needed, a new `spectrum.js`, `skill/assets/ops/pipeline.css`, tests.

1. `PIPELINE_VIEWS` becomes `['board','spectrum']`; the switch shows Board, Spectrum, Run Log.
2. The drawing as in the prototype: five glowing mesh ridges (one per machine, page order back to front as the prototype), floor grid, "TIME →", left legend, event strip. Window: the last 60 minutes.
3. Data: history from `/rollups?res=60` (fetched on open and every 60 s); the live front edge from the store (busy agents from each machine's latest sample, events counted from live agent-action events in the current minute). Ridge height = events per minute, scaled to the busiest machine-minute in the window, with a floor (a minute needs at least 3 events to rise above a low baseline) so stray single events do not become peaks; twinkling points = busy agents: for each minute, one glowing point per busy agent (rounded, capped at 8) placed along that minute of the crest, each twinkling on its own phase. The terrain keeps flowing and twinkling at all times (calm, not frozen, when quiet). A machine whose host is stale is dimmed with "no data since <time>".
4. Tap a legend entry or a ridge: solo it and open the top-centre card with that machine's agents (as the Board's card). The event strip shows the newest events coloured by machine.

Failing tests first: rollup merge with the live edge; height scaling and the floor; points from busy counts and the cap; stale dimming; solo and card; data-anim; reduced motion.
