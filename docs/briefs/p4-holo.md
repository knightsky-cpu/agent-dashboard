# P4 · Holo Space: the 3D live agent graph that replaces the Tree (owner decision, 2026-12-06)

For: the Codex builder of lane H. `AGENTS.md` applies; `docs/briefs/p4-lane-p.md` (lane rules and verification) and the LP5 to LP8b briefs (layout, honesty, security, keyboard and scroll-lock rules) apply to every pass here. Each pass's own section names its branch, base and files.

## The decision

The owner ran a design workshop for the Graph tab, found the Tree "kind of sucks on the Duo", and chose **Holo Space (3D)**, the owner's own idea: "a high dimensional plot graph that's manipulatable: I can rotate it in all directions, zoom into clusters (the machines and the agent processes on them), with trails between the agent processes showing the live activity." Art direction: "very futuristic sci-fi". Owner's scope answer: **Holo Space replaces the Tree everywhere** (the Graph tab `/view/graph` and the `/ops` graph dock); the switch becomes **Holo | Ring**; the Ring is unchanged; the Tree code is retired once Holo Space is live.

The approved prototype is `.tmp/lane-h/reference/option-5-holo-space.html` in your worktree (with `sample-data.js`, `sample-scale.js` and `theme.css` beside it; the lead copies them in). It is the visual and interaction reference, not code to paste: it runs on sample data, inline scripts and inline styles, none of which production allows.

## What carries over from the prototype

- **Scene.** Each machine is a free-floating cloud of its agents' nodes in the machine colour, around a small core spark (where comets start), with a camera-facing name label. **Owner, 2026-12-06: no rings, lattices, stage decks, halos or floor circles around a machine's agents; they float freely in the space** (the prototype was updated to match). A faint holographic grid floor, depth fog and an optional starfield stay; HUD framing in the approved palette (corner brackets, a camera readout such as `CAM θ 036° · φ +25° · R 1120`, a small axis key).
- **Meaning of position (shown in the axis key).** Machines spread around the scene in a fixed order (the order the store lists them). Inside a cluster: vertical axis = stage from the agent's role or kind (plan/coordination at the top, then build and Codex lanes, review and first pass, merge, person approval at the bottom); distance from the cluster core grows with time since the agent's last observed event (capped); node size = CPU from the process sample (a floor size when there is no sample); glow = status (busy bright and breathing, waiting orange, idle dim, not running a dark wireframe point that is still visible and labelled when focused).
- **Interaction.** One-finger drag or mouse drag orbits in all directions with inertia; pinch or wheel zooms; two-finger drag or right-drag pans; double-tap a cluster, or tap its chip in the machine bar under the scene, flies the camera smoothly into that machine and shows its agents' names; tapping a node opens the agent's card (the existing pop-out on the focused views and narrow `/ops`, the inspector on wide `/ops`, as LP7 set up); a Reset view button; on-screen orbit and zoom buttons (44 × 44 px); keyboard: arrows orbit, + and − zoom, 0 shows all machines, 1 to 9 fly to a machine, Enter opens the focused node. The agent list for the focused machine sits under the scene, so every name is reachable without the canvas (screen readers and folded phones).
- **Live activity, honestly.** Today's data has no links between agents. Each **observed** event for an agent launches a light comet from its machine's core to its node, leaving a fading trail; inferred items never trigger it. An optional "event order" mode draws a fading ribbon from each event's agent to the next event's agent, labelled "event order, not a message between agents". Agent-to-agent trails along real links appear only when the data carries them (P2); until then the switch for them is absent, not faked. A stale machine's cluster goes cold (desaturated, no motion) and says "stale since HH:MM". Inferred agents are dashed orange rings with "≈".
- **Motion.** A slow auto-rotate when idle that stops on touch; all motion off under `prefers-reduced-motion` (no comets or auto-rotate; a static highlight instead). Cap at 60 fps, render only when something changed or is animating, and stop the loop when the page is hidden or the view is not shown. 50 agents must stay smooth on a phone.

## Production rules that differ from the prototype

- Production modules only, under `skill/assets/ops/js/` (ES modules like the others), styles in `skill/assets/ops/*.css`. No inline script, no `style=` attribute (CSSOM writes are fine), the nonce CSP untouched, every data value through `esc()`, colours through `hex()`. No library, no network call, no new storage key (the view choice uses the existing UI-state record, replacing `tree` with `holo`; a stored `tree` reads as `holo`).
- Data comes from the store as it is today (machines with agents and their process samples, unrecorded processes as inferred agents, host stale flags, the event log); where a field the prototype used does not exist, show it as absent ("no sample"), never invented.
- LP5's layout rule holds: in the page view the scene's height derives from its width (about 1:1 on phones, 16:10 when wide), the page fits the width and scrolls vertically, and nothing is sized from the viewport height. LP8's expanded view (Max/F) shows Holo Space full screen, with the same transient state and scroll lock.

## Passes

### LH1 · the scene model and camera math (pure, no DOM)
Branch `p4/holo`, worktree `.worktrees/lane-h`, base `main` at the commit the lead names. Files (new only): `skill/assets/ops/js/holo-math.js`, `skill/assets/ops/js/holo-layout.js`, `tests/js/ops-holo-math.test.mjs`, `tests/js/ops-holo-layout.test.mjs`. Also `skill/assets/ops/index.html`, only to add `holo-math` and `holo-layout` to the boot script's `data-modules` list, because `tests/test_ops_routes.py` requires every module on disk to be listed there (lead resolution of the first LH1 stop, 2026-12-06).
- `holo-math.js`: small vector and matrix helpers, perspective projection of a 3D point to screen (with depth for sorting), an orbit camera (azimuth, elevation clamped short of the poles, radius clamped, pan offset), inertia decay, eased fly-to between camera states, and a hit test that returns the nearest node under a screen point within a radius, front-most first.
- `holo-layout.js`: a pure function from the store's state (plus `now`) to a scene model: machine clusters (id, name, colour, centre, radius, stale, stale-since), agent nodes (id, machine, name, stage band, position, size from CPU, status, provenance, last observed event time), stable positions (an agent keeps its slot when others come and go; ids with null-prototype lookups as `ring-layout.js` does), and the comet list for observed events only. Inferred and stale rules as above.
- Tests (RED first): projection and orbit maths; clamping; inertia; fly-to easing end state; hit-test ordering; stage bands from kinds (unknown kinds land in the build band); idle distance growth and cap; CPU size floor; stable slots under roster change; observed-only comets; stale clusters produce no comets; inferred marked; hostile ids (`__proto__`, `constructor`) are ordinary keys.

### LH1b · fixes from the LH1 review (lead, 2026-12-06)
Branch `p4/holo`, base LH1 as committed. Files: the LH1 files only (`holo-math.js`, `holo-layout.js`, their tests). **Lead resolution of the first LH1b stop (2026-12-06):** also `skill/assets/ops/js/store.js` and its existing tests, for one additive change only: each retained log entry keeps the **structured join key taken from its own event** (the fields the reducer already uses to attribute a pulse, such as the host id with the pid, session id or record name from structured event data; `null` when the event carries none), never a resolved agent, for live events and for `/history` backfill alike. Because the key comes only from the event, it is identical whatever order history and snapshots arrive in, so the existing full-log equality test (F8) keeps passing unchanged. `holo-layout.js` resolves each key against the current state when it builds the scene (the same rules as pulse attribution: structured data only, never guessed from text; ambiguous or unmapped keys stay unattributed). (Second lead resolution, after the stop on F8, 2026-12-06.) No other store field, shape or behaviour changes; every existing store, pipeline and panel test must still pass unchanged. Every item is a fix: answer the six questions and give each a regression test that fails on LH1.
1. **Last observed time comes from the event log, not the pulse list (blocking; found by both reviewers).** `layoutHolo` reads `lastObserved` only from `state.pulses`, which the real reducer prunes after about 5 s whenever another event arrives (and `/history` backfill never creates pulses). An agent seen 6 s ago then jumps to the capped "idle 10 min or more" distance. Take each agent's last observed event time from the store's retained event log (observed events only, the same attribution rules), with pulses used only for animation. Test it with the real `store.js` reducer: event for agent A at T0, event for agent B at T0+6 s, layout at T0+7 s keeps A's distance near 7 s.
2. **Never observed is not the same as idle 10 minutes (minor).** An agent with no observed event must not sit at the capped distance. Give it a distinct, documented placement (for example its own outer shell beyond the cap) and a `lastObserved: null` / `observed: false` flag the renderer can show as "no observed activity", so missing data never reads as a measured idle time.
3. **Stale clusters freeze in place.** When a host is stale with no `staleSince`, nodes keep their last computed distances instead of jumping (freeze against the last known time, or treat the age as unknown per item 2 but without moving already-placed nodes).
4. **Robust inputs (nits).** `flyTo` with `t = +Infinity` returns the end state (NaN stays the start); `inertia` with an infinite `dt` finishes the glide like a very large `dt`; `project` returns null when the transformed depth or coordinates are not finite; `unit` of a vector with an infinite component returns a safe value; null or undefined arguments and null list entries never throw (`camera(null)`, `orbit(c, null)`, `inertia(c, undefined, dt)`, `project(p, null, view)`, `hitTest(nodes, undefined)`, a `null` node, `log:[null]`, `pulses:[null]`); pan is bounded to a documented range; non-finite CPU totals are treated as no sample; machine spacing counts unique machine ids only and a duplicate id's agents are merged into the first, not dropped.

### LH1c · fixes from the LH1b review (lead, 2026-12-06)
Branch `p4/holo`, base LH1b as committed. Files: `holo-layout.js`, `holo-math.js` and their tests only (no `store.js` change). Every item is a fix with the six questions and a regression test that fails on LH1b.
1. **Not-running agents keep their measured age (blocking; agy review).** An agent with status `off` and an observed event is placed at a fixed distance (106) whatever its age, so an agent seen 7 s ago reads as idle over 10 minutes. Its distance must come from its observed age like any other agent; "not running" is shown by its glow and style (the renderer's job), never by distance. Document the distance rules in the module.
2. **Inferred names never erase a recorded agent's attribution (blocking; cross-check).** The name lookup counts inferred (unrecorded process) nodes, so a process label equal to a recorded agent's name makes that name ambiguous and the recorded agent loses its real evidence and comets. Recorded agents resolve first, by the same rules the store's pulse attribution uses; inferred nodes can never take or blank a recorded agent's events.
3. **Evidence outlives the 400-entry log (minor).** `lastObserved` comes only from the store's log, which keeps the last 400 entries; once an agent's last event scrolls out, the agent shows as never observed. Carry each agent's `lastObserved` forward from the previous scene (the layout already takes the previous scene for stale freezing) when the log no longer holds a newer event, so an agent once observed is never shown as never observed while it is in the roster.
4. **Nits:** drop the redundant provenance check; `unit()` of a non-list returns a safe value; spread agents that share a stage band and hash to nearly the same angle (a minimum angular separation, stable across frames) so nodes do not sit on top of each other at 50 agents.

### LH2 · the renderer and interaction (after LP8b is merged; the lead rebases lane H)
Files: new `skill/assets/ops/js/holo-view.js`, `skill/assets/ops/holo.css`, their tests, and `docs/p4-design.md`. The view mounts like `ring-view.js` and draws on a canvas, with the machine bar, the camera controls and the agent list as real DOM below or over it. Everything in "What carries over" except the wiring into the dock.

**LH2 additions (lead, 2026-12-06, from the LH1c review and cross-check).** Branch `p4/holo`, base `main` at the LH1c merge (the lead names the hash). LP8b is merged. The reference prototype in `.tmp/lane-h/reference/` is the approved **rings-removed** version (the lead refreshed it; if it still draws a floor ring, an orbit ruler or lattices around clusters, stop and report). Besides the LH2 files above, you may also change `holo-layout.js` and `tests/js/ops-holo-layout.test.mjs`, only for items 2 to 4 below. **Lead resolution of the first LH2 stop (2026-12-06):** you may also change `skill/assets/ops/index.html`, only to add `holo-view` to the boot script's `data-modules` list and `holo` to its `data-css` list (the existing route tests require every module and stylesheet on disk to be listed). Nothing else in that file, and no dock wiring (that is LH3). Items 2 to 4 are fixes: answer the six questions and add a regression test that fails on LH1c.
1. **Always chain the previous scene.** Slot stability and carried-forward evidence hold only when the caller passes the previous scene to `layoutHolo`. The view keeps its last scene and passes it on every layout, including after a re-mount, a view switch (Holo to Ring and back), the expanded view and a page that was hidden. Test it: a roster change after a re-mount moves no resident's slot.
2. **The stale freeze never puts an observed node in the never-observed shell.** With a stale host and no `staleSince`, a node placed at the never-observed distance must not keep that distance once it has observed evidence. Freeze only when the prior node's `observed` matches the current one; otherwise place it by its measured age.
3. **The carry-forward stale guard gets a test** (around `holo-layout.js:165`, `prior.lastObserved <= cluster.staleSince`), and a module comment saying which rule wins when that guard and "once observed is never shown as never observed" disagree. Also document that carried-forward evidence is historical and is not re-resolved when the roster changes.
4. **Spacing at scale.** (a) At 50 agents, nodes in one machine and stage band must not overlap on screen near the core. Make the minimum separation work in world units at each distance, consistent with how the renderer turns `size` into a radius. (b) Cluster centres must spread so neighbouring clusters' outer shells (the never-observed distance) do not overlap for up to 12 machines. Slots stay stable across frames. Re-quantising past 64 nodes in one band is beyond the approved 50-agent scene: leave it, and leave the comment that says so.

### LH2b · fixes from the LH2 review, cross-check and visual check (lead, 2026-12-06)
Branch `p4/holo`, base LH2 as committed (the lead names the hash). Files: `holo-view.js`, `holo.css`, `holo-layout.js`, their tests and `docs/p4-design.md` (no `index.html`, no dock wiring). Evidence in your worktree at `.tmp/lane-h/evidence-lh2/`: `agy-19.md` (Echo review 19), `crosscheck-lh2.json` (`verified`, `nits`, with reproductions), `visual-check.md` and screenshots described there. Every fix gets the six questions and a regression test that fails on LH2; visual items get the tests that can be written (geometry, DOM, draw calls) and the lead checks the rest in a browser.
1. **Tests that can fail (blocking; review F1, F2).** A test that drives Tab and Shift+Tab inside the pop-out, including Shift+Tab while the dialog container itself has focus (that case escapes today: treat focus on the dialog like focus outside, in both directions; cross-check S2). The remount slot test must tell the resident from the newcomer (a distinct status, CPU or label), so it fails when the previous scene is not chained.
2. **No crash before the first render (blocking; review F3):** every `mem.scene` use is guarded; double-tap, keys and buttons before `render` are harmless.
3. **The frame cap never drops real frames (blocking; cross-check).** Use the rAF timestamp for both the loop and the draw gate, with a tolerance (for example skip only below about 15 ms), so a 60 Hz display draws every frame and a 120 Hz one about every other. Test with 16.66 and 16.67 ms gaps.
4. **No blank frames (blocking; cross-check).** Set `canvas.width` and `height` only when they change (setting them clears the bitmap); a render with an unchanged size never blanks the canvas.
5. **Double-tap flies in on touch (blocking; cross-check).** A single tap must not open the card before a second tap can arrive: wait out the double-tap window (about 300 ms) before opening, and cancel the open when the second tap comes. Mouse click and Enter still open at once.
6. **Hit testing matches what is drawn (blocking; cross-check).** The hit radius is at least the drawn radius (with the 14 px mouse and 22 px touch minimums), and a front disc that covers the point wins over a back node whose centre is closer.
7. **Visual fidelity to the approved prototype (the lead's check, at 382×562, 704×786, 786×669, 1440×900):**
   - V1: in the overview the clouds fill the canvas (fit the camera radius to the clusters' bounds for the canvas aspect), and nodes read as glowing points like the prototype: a soft glow sized like the prototype's (glow may overlap), busy nodes visibly breathing, while the solid footprint stays non-overlapping. Compute each band's shared scale from world-space geometry, not from each frame's screen gaps, so node sizes never pump while orbiting (cross-check: sizes must encode CPU, not camera angle).
   - V2: labels never stack unreadably on fly-in: skip or offset a label that would overlap one already placed, with priority focused or selected, then busy, waiting, idle, not running; every name stays in the DOM list.
   - V3: the HUD gets the small axis key from the prototype (↕ STAGE, ↔ IDLE TIME; DOM or canvas, no `style=`), and a focused cluster shows its stage-band labels (PLAN, BUILD, REVIEW, MERGE, PERSON) beside it.
   - V4: cluster labels add "N busy · M agents" like the prototype.
8. **Minors:** review F4 (the reduced-motion highlight timer re-arms while marks remain, with a test); F5 (`aria-pressed` on Auto rotate reflects whether it is actually rotating; one click resumes after a drag); cross-check S1 (focus stays on "All machines" after the bar is rebuilt: restore focus by `data-action` too); XC1 (a store reset keeps slot positions: chain the previous scene for slots, but do not carry evidence across a reset, and document it); XC2 (a comet fires and "observed just now" applies only when the event's own time, corrected by the host's clock offset when the store has it, is inside the window; otherwise use the event time for age); XC3 (event-order mode with no distinct predecessor falls back to a comet, and never draws a ribbon from an agent to itself).
9. **Nits:** F6 `Object.hasOwn` for key actions; F7 inferred and off nodes stroked once, keeping stale dimming; F8 IntersectionObserver uses the latest entry; F9 `domSig` includes stage and machine, and `resize()` after `destroy` does nothing; S3 isolate untrusted names with `<bdi>` in the agent rows and pop-out header; XC4 under reduced motion the caption describes the static highlight. (S4, `inspector.js` kind lookup, is outside this lane: the lead logs it for lane P.)

### LH2c · comets at real delivery latency, tests that can fail, steadier labels (lead, 2026-12-06)
Branch `p4/holo`, base LH2b as committed (the lead names the hash). Same files as LH2b. Echo review 23 passed LH2b; the lead's cross-check found one production bug and several test gaps, and the lead's visual check two minor items. Evidence: `.tmp/lane-h/evidence-lh2b/` (`agy-23.md`, `crosscheck-lh2b.json`, `visual-check.md`). Six questions and RED first for fixes; for tests-only items show each mutant in a scratch copy under `.tmp/lane-h/` and the test that fails on it.
1. **Every observed event that arrives in normal use draws a full comet (blocking; cross-check XC17-H1).** LH2b times comets from the event's corrected host time, but under P1 an event reaches the page about 3 s or more after it happened (spool, 3 s pull, SSH, SSE), so most comets are consumed and never drawn. **Lead resolution:** eligibility uses observation time; the animation uses receipt time. A comet fires when the event's corrected time is no more than 15 s before its receipt (`pulse.at`) and the receipt is inside the existing 5 s window; it is drawn from receipt, so it always plays in full. Older events (a spool backlog after an outage) fire no comet but still set the age. Reduced motion uses exactly the same eligibility. Test with the real `store.js` reducer at delivery latencies of 0.2, 1, 3, 5 and 10 s (full comet) and 20 s (none), in both motion modes. Document the rule in `docs/p4-design.md`.
2. **Event time from the future never reads as "just now" for ever (minor; XC17-H3).** Cap an event's corrected time at its receipt time (or ingest time) before it sets the age. An observed event with no numeric `ts` uses its ingest time (nit XC17-H4) rather than reading as never observed.
3. **Tests that can fail for LH2b items 3, 4 and 7 (blocking, tests only; XC17-4, XC17-5).** A test where `performance.now()` runs a few ms ahead of the rAF timestamp, failing if the draw gate goes back to `performance.now()`; a test that a real size change is followed by a draw, failing without `lastDrawAt = -Infinity` in `measure()`; the overview fit tested with 1 and 12 machines (failing on a fixed radius); the glow size in the crowded case asserted from the unshrunk size (failing when it follows the fitted solid radius); label placement respects the reserved HUD and plate areas; the overview labels only what the focus rule allows.
4. **Minors:** XC17-2 the frame gate carries the budget forward (step `lastDrawAt` by about 16.7 ms instead of resetting to the timestamp), so 75, 90, 100, 144 and 165 Hz displays draw near 60 fps while 60 and 120 Hz keep their current results (test each); XC17-1 labels keep their previous slot when it is still free and change visibility only after a few stable frames, so orbiting does not make them flicker (test with the cross-check's orbit probe: no one-frame blinks); XC17-3 and review M2 a pending single-tap open is cancelled by any new pointer down elsewhere and by fly-in, overview, a control action or opening another card; review M1 a mouse double-click on a cluster flies in again.
5. **The lead's visual items (minor):** VR1 cluster labels use the same collision rule as agent labels (focused cluster first, then by busy count; a label that cannot be placed is dropped whole, never partly hidden behind another plate); VR2 the overview frames to the nodes' actual extent plus a margin, not to the never-observed shells, so at 704, 786 and 1440 wide the clouds use most of the canvas width. Keep 1 and 12 machines inside the frame.
6. **Nits:** review N1 (`focusOutput` written only when its content changes), N2 (status rank lookups with a null-prototype map), N3 (remove the duplicate trailing tests; add one for `n.machine` in `domSig`); XC17-6 separate tests for the 8 px movement cancel and the pointercancel cancel.

### LH2d · two tests that can fail (lead, 2026-12-06)
Branch `p4/holo`, base LH2c as committed (the lead names the hash). Files: `tests/js/ops-holo-view.test.mjs` only (tests only; production unchanged unless a test shows a real defect). Echo review 26 found LH2c's production behaviour sound and two of its tests unable to fail; the lead reproduced F2. Evidence: `.tmp/lane-h/evidence-lh2c/agy-26.md`. Show each mutant in a scratch copy under `.tmp/lane-h/` and the test that fails on it.
1. **Slot retention (blocking; review F1).** Drive `placeLabels` past the 3-draw residence hold (to draw 4 or later) so the test fails when `old && free(old) ? old :` is removed and the label jumps to another slot.
2. **Hostile status ranks (blocking; review F2).** Use ids that do not already sort into the expected order (for example `aaa-hostile` with status `constructor`, `toString` and `__proto__`), so the test fails when `rank` is a plain object.
3. **Nit (review F3):** pin `frame()`'s pre-check to the rAF timestamp with a 120 Hz case where `performance.now()` runs ahead.

### LH2e · the overview stays on screen while it turns, labels settle without motion, mouse double-click (lead, 2026-12-06)
Branch `p4/holo`, base LH2d as committed (the lead names the hash). Same files as LH2c. The lead's cross-check of LH2c (evidence: `.tmp/lane-h/evidence-lh2c/crosscheck-lh2c.json`) found three blocking problems a user would see. Six questions and RED first for each.
1. **Auto-rotate never carries a cloud off the canvas (blocking; XC21-M1, a regression from LH2b).** LH2c fits the overview's pan and radius tightly to one azimuth's silhouette, and auto-rotate orbits around that pan without refitting, so within 20 to 40 s whole clouds leave the frame (worst at 382 with 2 machines). Fit so the occupied scene stays inside the canvas at every azimuth the orbit reaches (for example fit the occupied extent's bounding sphere around its centre, or refit as the camera turns), keeping VR2 (the clouds use most of the canvas, not the never-observed shells). Test by orbiting 0 to 360 degrees for 1, 2, 3, 5 and 12 machines at 382×382, 786×491 and 1440×900: no node off the canvas.
2. **Labels settle on a still scene (blocking; XC21-M2).** The 3-draw label gate assumes more frames follow; a scene that is not animating (auto-rotate off or touched, no busy agents, an all-stale scene) draws once per input, so labels stay hidden or held after a key, a control or a fly-in. Keep drawing (or schedule the few extra frames needed) until labels are settled, then stop; test that labels appear after a single input on a still scene.
3. **A mouse double-click flies in (blocking; XC21-M3).** On the graph view and narrow `/ops` the first click opens the card at once and its overlay takes the second click, so double-click near a node opens and closes a card instead of flying in. Give mouse clicks on the canvas the same short double-click window as touch (Enter on a focused node and clicks on list rows stay immediate), and test both.
4. **Nits:** XC21-M4 reduced-motion draws do not advance the frame budget; XC21-C2 a last-resort cap so a future corrected time without ingest or receipt never reads as just now; document in `docs/p4-design.md` that ages and comets assume the browser clock is roughly in step with the hub (XC21-C1), as a known assumption.

### LH2f · the guards LH2e added get tests; resume, still-scene and clock-cap edges (lead, 2026-12-06)
Base LH2e as committed (the lead names the hash). Same files as LH2e. Evidence: `.tmp/lane-h/evidence-lh2e/` (`agy-33.md` is Echo review 33, FAIL; `crosscheck-lh2e.json` is the lead's cross-check). Review 33 found LH2e's production code sound and cheap, at about 0.01 ms per draw. Six questions and RED first. For tests-only items, show each mutant in a scratch copy.
1. **The refit guards fail without themselves (blocking, tests only; review 33 F1, the lead confirmed both mutants pass 839/839).**
   - Without `!flight`, Reset after a fly-in snaps to the overview instead of easing. A test must catch that: R must ease, for example 430 then 443 then 616 then 802, never jump to the end at the first frame.
   - Without `!mem.focus`, pressing Auto rotate while focused on a machine leaves the focus for the overview. A test must catch that too.
   - Also add a test that fails when `clusterSlots` is dropped from `labelsSettling()` (review 33 F2). On a 12-machine still overview, one ArrowRight press must leave the cluster plates settled after the following renders.
2. **Resuming Auto rotate eases back (minor; XC24-L1).** After a manual zoom, pan or drag, pressing Auto rotate now snaps the camera to the fitted overview in one frame. Fly there instead, with the same easing as Reset, then keep refitting per draw. A test: zoom in four times, press Auto rotate, and R never jumps by more than a flight frame's step.
3. **No endless loop with no drawable area (minor; XC24-L2).** When the stage is 0×0, `labelsSettling()` is false, or the slot maps are cleared, so a still scene with a pending label stops requesting frames. A test covers the 0×0 resize with a pending focus label: no frames are requested, and settling resumes once the stage has a size again.
4. **The last-resort clock cap holds while the event stays in the log (minor; XC24-L3, L4).**
   - Key the cap by the event alone (its id), never by a value derived from the host offset, so an ordinary change of offset does not reset it.
   - Keep the cap while the event is in the log, even through a layout where its node cannot be resolved, for example a sample without that pid.
   - Also store the cap when the time was capped at a pulse receipt and the event has no ingest time, so the cap survives the pulse being pruned after 5 s.
   - Tests for each, plus the existing reset and eviction tests. This path only affects malformed or foreign events; the hub always stamps an ingest time.
5. **Mouse double-click and Escape (minor; XC24-I1, I2; review 33 F3).**
   - A second mouse press that starts inside the 330 ms window holds the pending open until its release, and decides there: a second click flies in, and a drag opens nothing.
   - Escape during the window cancels the pending open.
   - A right-click or other non-primary press during the window cancels it.
   - Tests for each, including a double-click whose release-to-release time is about 400 ms with a 100 ms press.
6. **The HUD keeps its plates (nit; XC24-F1).** Reserve the top-left HUD box in the overview fit's top margin, so that at 382 wide with 2 machines no cluster plate is hidden for seconds each half-turn. Keep every disc on the canvas, as LH2e requires. A test at 382×562 with 2 machines over a full turn: every cluster plate is placed in at least 95% of frames.

### LH2g · the zero-area guard is tested; Auto during Reset; cap scope (lead, 2026-12-06)
Base LH2f as committed (the lead names the hash). Same files as LH2f. Evidence: `.tmp/lane-h/evidence-lh2f/` (`agy-37.md` is Echo review 37, PASS with F1 and F2; `crosscheck-lh2f.json` is the lead's cross-check). Six questions and RED first. Show each mutant in a scratch copy.
1. **The `measure()` zero-area guard fails without itself (blocking, test only; review 37 F1, XC29-T1, XC29-1).** An idle scene with Auto rotate off is settled. An ordinary `render()` (or two renders inside one frame budget) leaves `drawWanted` set. The stage then goes to 0×0 with `resize()`. Over 4 s the queue empties. The test must fail when `if (!width || !height) drawWanted = false;` is removed.
2. **No frame loop at zero area at all (minor; XC29-5, existing since LH2e).** `animating()` is false while the stage has no area, even with a busy agent or Auto rotate on. Drawing resumes on the next resize with an area. Test both cases.
3. **Auto rotate during a Reset or All-machines flight keeps that flight's elevation (minor; XC29-C1).** Fit from `flight.to` when an overview flight is running, or let it finish and then rotate. Never restart the ease from rest. Also test review 37 F2: Auto off then straight back on, with no camera move, starts no flight.
4. **A clock cap applies only to the event it was made for (minor; XC29-2).** Apply a stored cap only to an event that still has neither a receipt nor an ingest time, and whose own corrected time is the one the cap was made for. Key by event id plus that time, never by anything that includes the host offset. A valid event that reuses an id after an undetected hub restart is never clamped. Test it.
5. **Escape on a held second press (nit; XC29-I1).** Escape while the second press is down cancels both the pending open and that press's release: no card opens 330 ms later.

**Lead resolution of the first LH2g stop (2026-12-06).** Item 2 supersedes item 1's guard. Once `animating()` is false at zero area, the `measure()` reset of `drawWanted` cannot be proven, and keeping it is harmless. Item 1's queue test, with a deferred draw pending, then becomes a test of item 2. The zero-area tests must fail when item 2's check in `animating()` is removed, in each of three cases: a deferred draw pending, a busy agent on a fresh machine, and Auto rotate on. The builder may remove the `measure()` line or keep it, and says which.

### LH3 · wiring and retiring the Tree
Files: `dock.js`, `views.js`, `main.js` (keys), `ui-state.js` (the `tree` to `holo` migration only), `index.html` only if a stylesheet must be listed, the help text, their tests, and removing `tree-view.js`, `tree-layout.js` and their tests. The switch reads Holo | Ring everywhere; T becomes H for Holo (T kept as an alias); `/ops` and `/view/graph` both work in every dock state, including LP8's expanded view.

Report each pass to `.tmp/lane-h/report-<pass>.md`. Verification as in `docs/briefs/p4-lane-p.md`. The lead checks LH2 and LH3 visually at 382×562, 704×786, 786×669 and 1440×900, against the prototype.

### LH3 additions (lead, 2026-12-07)

Branch `p4/holo`, worktree `.worktrees/lane-h`, base `main` at the hash the lead names (LH2g and lane P's LP10c are merged). The owner has put the mission graph first, so this pass wires Holo Space into the page and retires the Tree.

**Files.** Besides the LH3 list above, the pass may change:
- `tiers.js` (the modes, the default mode and the dock heights) and `legend.js` (the help text);
- the dock and Tree rules in `dock.css` and `chrome.css`;
- `holo-view.js`, `holo-layout.js` and `holo.css`, only for the wiring and item 4;
- every test of these files, and `docs/p4-design.md`.

It removes `tree-view.js`, `tree-layout.js` and `tests/js/ops-tree-layout.test.mjs`, and drops their entries from `index.html`'s boot lists. If another file needs a change, stop and report.

1. **Holo | Ring everywhere.**
   - The switch, labels, icons, keys, aria text, key strip and help read Holo where they read Tree.
   - H selects Holo, and T stays as an alias. The radio group's arrow, Home and End keys work as before.
   - Holo takes the Tree's place in the default-mode rule: Holo on a desktop, Ring in portrait (or square) below one, Holo in landscape.
   - The Ring is unchanged.
2. **One stored state, migrated.**
   - `mode: 'tree'` in storage, and `#graph=tree` in the hash, both read as `holo`.
   - `#graph=holo` is accepted.
   - The saved panel height `h.tree` carries over to `h.holo`.
   - No new storage key. Unknown modes still fall back as they do today.
3. **Every place and state works.**
   - `/ops` in collapsed, expanded and max (F), and `/view/graph` in page flow and transient max.
   - Holo mounts through the dock like the Ring and stops its frame loop while hidden or collapsed (LH2's rule).
   - Tapping a node opens the same card or inspector as LP7. Scroll lock and Escape behave as LP8 set up.
   - In page flow, the scene's height comes from its width (LP5).
   - Tests cover each place and state, the migration, the keys, and that no Tree module is imported or listed.
4. **LH2g carry-overs (minor, from Echo review 39 and the LH2g cross-check; evidence in `.tmp/lane-h/evidence-lh3/`).** Each is a fix with the six questions and a regression test.
   - XC31-I1: a triple click or tap on a node no longer cancels the fly-in started by the double click.
   - XC31-1: a pulse receipt keeps its clock cap when the host offset moves the corrected time below the receipt.
   - XC31-2: Auto's eased resume skips only an overview flight. A fly-in whose machine vanished mid-flight is not one.
   - Take the nits where they are cheap, and list the rest in the report: review 39 F1 and F2, and XC31-I2, I3, 3 and 4.
5. **Nothing else changes.** The store, the feed, the pipeline, machines and accounts views, and the scroll code stay as they are. The Run Log work is parked by the owner.

The lead then checks it visually at 382×562, 704×786, 786×669 and 1440×900, on `/ops` and `/view/graph`, against the prototype. Report to `.tmp/lane-h/report-lh3.md`.

**Lead resolution of the first LH3 stop (2026-12-07).** AGENTS.md forbids a builder to delete files it did not create, so the lead deletes them. Before the pass restarts, the lead removes `tree-view.js`, `tree-layout.js` and `tests/js/ops-tree-layout.test.mjs` from the worktree, without committing. The builder starts from that state, with the files missing and any imports of them broken. It does everything else the LH3 sections ask, deletes nothing, and the lead commits the deletions together with the pass. If any other file has to go, stop and report.

### LH3b · fixes from Echo review 50 and the LH3 cross-check (lead, 2026-12-07)

Branch `p4/holo`, base LH3 as committed (b01eef3). Same files as LH3. Evidence: `.tmp/lane-h/evidence-lh3b/`, holding `agy-50.md` and `crosscheck-lh3.json` (the cross-check's scratch harnesses are under `.tmp/xcheck50/`; read them, but write your own tests). Fixes get the six questions and RED first. For tests-only items, show each mutant in a scratch copy and name the test that fails on it.

1. **One Escape closes only Holo's card (blocking, a fix; XC50-1).** On narrow `/ops`, Holo opens its own card, so the inspector stays unselected. `pipeline.js`'s `onDocKey` then also clears the remembered role on the same Escape, which breaks the LP6c Escape order. Fix it inside the LH3 files if you can: for example, Holo stops other document listeners while its card is open, and works whatever order the listeners were registered in. If the fix needs `pipeline.js` (for example, its `onDocKey` skipping while a visible `aria-modal` card is open), stop and report: lane P is parked. Test it on narrow `/ops` with a role set, in both registration orders. The first Escape closes the card; a second Escape clears the role.
2. **The switch is pinned (blocking, tests; XC50-2, review F3, F4).** Holo's view is hidden in Ring mode and the Ring's in Holo mode. The dock's aria-label, the subtitle (`.dk-sub`) and the grip's aria-valuetext all follow the mode. ArrowUp and ArrowDown switch it, as ArrowLeft, ArrowRight, Home and End do. Each must fail on its own mutant.
3. **The legend follows the mode (blocking, tests; XC50-3, review F1).** Mount `legend.js`. Holo mode shows the Holo help group and Ring mode the Ring one. The fallback for an unknown mode is Holo.
4. **The carry-over fixes are pinned (blocking, tests; review F2, F5, and the tests lens).** XC31-I1's absorption window, the 330 ms, and its 34 px distance each fail when removed or widened. `cancelTap` clears the absorbed tap. XC31-I3's two cancellation paths are tested separately: the chorded `pointermove` with `buttons !== 1`, and `contextmenu`.
5. **Minors and nits.** Holo does not lay out or draw while it is hidden by the Ring or by a collapsed `/ops` dock (XC50-4). Remove the unused Tree key CSS (review F6) and the redundant check (review F7). List any you leave.

Report to `.tmp/lane-h/report-lh3b.md`.

### LH3c · the Escape fix holds in a real page (lead, 2026-12-07)

Branch `p4/holo`, base LH3b as committed (66222b4). Same files as LH3. Evidence: `.tmp/lane-h/evidence-lh3c/lead-browser.md`. In a real browser, LH3b's fix for XC50-1 does not work, although its tests pass. One Escape on narrow `/ops`, with Holo's own card open and a role set, still closes the card and clears the role.

1. **Find why (blocking, a fix; the six questions).** Find out why Holo's window-capture listener does not stop the event in the real page, when a listener added after it still receives the event. Possible causes include:
   - the listener was removed or never attached on the path the real dock takes (mount, re-render, the LH3b active/inactive changes);
   - an early return before `stopImmediatePropagation`;
   - an ordering difference between the test's DOM model and a browser's.

   Fix the cause in the LH3 files. If the fix needs `pipeline.js`, stop and report.
2. **A test that would have caught it (blocking).** The regression test drives the real `main.js`, `views.js`, `dock.js`, `pipeline.js` and `holo-view.js` mounted together, in the order the real page mounts them, with listener and capture semantics that match a browser. That means: window capture runs before document capture, `stopImmediatePropagation` stops later listeners on the same target, and listeners run in registration order. Check your DOM model against these rules in a small test of its own. The test must fail on LH3b.
3. Keep everything else from LH3b.

The lead re-checks it in the browser before review. Report to `.tmp/lane-h/report-lh3c.md`.

**Lead correction to LH3c (2026-12-07).** The lead's LH3c reproduction was wrong. The browser had kept LH3's `holo-view.js` in its cache: the stack of the running handler pointed at LH3's document listener, not LH3b's window listener. Reloaded with a query string, which passes to every module, LH3b behaves correctly at 704×786 with real key presses. The first Escape closes only Holo's card, keeps the role and puts focus back on the agent's row; the second Escape clears the role. LH3c's whole-page integration test is kept as coverage. It passes on LH3b, and its mutants (the listener moved to document capture; `stopImmediatePropagation` removed) fail it.

### LH3d · hidden Holo keeps its evidence; the inactive guards tested (lead, 2026-12-07)

Branch `p4/holo`, base LH3c as committed (2a38b52). Same files as LH3. Evidence: `.tmp/lane-h/evidence-lh3d/`, holding `crosscheck-lh3bc.json` and `agy-52.md` (Echo review 52, PASS with minors). The cross-check's harnesses are under `.tmp/xcheck53/`: read them, but write your own tests. Fixes get the six questions and RED first. For tests-only items, show each mutant in a scratch copy.

1. **Hidden Holo still keeps its evidence (blocking, a fix; XC53-1). Lead resolution of a conflict between brief items.** LH3b's item 5 (no layout or drawing while hidden) met its own words, but it broke LH1c item 3: an agent once observed is never shown as never observed. Events that arrive while Holo is hidden behind the Ring, a collapsed dock or a hidden page are lost once the 400-entry log rolls over. Resolve both:
   - while inactive, Holo folds only the evidence (each agent's last observed time, and its carried-forward state) on every render;
   - it does no scene layout for drawing, no measuring, no DOM and no drawing.

   Test it at 704 px with the real dock: Ring mode, then an observed event, then 400 filler events, then back to Holo. The agent keeps its observed age. The test fails on LH3c.
2. **The inactive guards are pinned (blocking, tests; XC53-2, XC53-3).**
   - Reduced-motion highlight timers stop while Holo is inactive: a page hidden, or the stage off screen, leaves no timer re-arming.
   - `refresh()` does no DOM work while inactive, including from a resize.

   Each fails on the reverted LH3 guard.
3. **Destroy removes the window listener (minor, tests; XC53-4, review 52 F1).** After `destroy()`, Escape on the window reaches later listeners.
4. **Nits:** review 52 F2 to F4, and the cross-check's nits, where cheap. List the rest.

The lead re-checks it in the browser (with cache busting) before review. Report to `.tmp/lane-h/report-lh3d.md`.

### LH3e · an off-screen stage keeps the list live; the LH3d controls pinned (lead, 2026-12-07)

Branch `p4/holo`, base LH3d as committed (d49252b before the rebase). Evidence: `.tmp/lane-h/evidence-lh3e/`, holding `agy-57.md` (Echo review 57: FAIL, F1 and F2 blocking) and `crosscheck-lh3d.json` (XC57-B, -1, -2, -3 blocking; XC57-A minor; XC57-4 and -5 nits). Each verified finding there has a reproduction.

1. **An off-screen stage stops the canvas only (blocking; XC57-B; lead resolution of a brief conflict).** LH3d's brief named "the stage off screen" as inactive, so `render()` skips all DOM when only the canvas has scrolled away. But the agent list, machine bar, key and an open card sit below the stage in the same flow (`/view/graph` at 382 px; the `/ops` dock's scroll), so they freeze while on screen. LH3 updated them. Resolution: two kinds of inactive.
   - **Hidden** (Ring mode, a collapsed dock, a hidden page): unchanged from LH3d, fold evidence only, no layout, no DOM, no drawing.
   - **Stage off screen** (the IntersectionObserver alone): no frame loop and no drawing, but every render still updates the list, machine bar and an open card from the store, with new agents added and removed ones gone. If the DOM needs the scene, run the layout; it is cheap. Never draw.
   - Tests: the cross-check's three XC57-B cases (382 px `/view/graph`, 704 px docked `/ops`, the card), failing on d49252b and passing after. Also a test that the off-screen stage still schedules no frames.
2. **The LH3d controls fail a test each (blocking; review 57 F1 and F2; XC57-1, -2, -3).**
   - The `mem.resetEvidence` latch, both ways: deleting `mem.resetEvidence = false;` must fail a test (the stale freeze after a store reset), and so must never setting it.
   - The LH2b reset control on the stale freeze ("a store reset keeps the previous placement, but never its evidence or freeze") gets a kill again (XC57-2).
   - `foldHoloEvidence`: the first-occurrence-wins guard (XC57-3), the duplicate machine id merge (F5), and the null-prototype `byMachine` with a hostile id such as `__proto__` (F2).
3. **Minors.**
   - XC57-A and review 57 F3: the stale freeze uses evidence folded while hidden. Freeze at the hidden-folded age, not the pre-hide scene's distance; compare `lastObserved` too. A test for each direction in the cross-check (observed while hidden; aged while hidden).
   - Review 57 F4: a test that a hide through `render()` cancels `stillTimer`.
   - XC57-4: a hide by `visibilitychange` or the IntersectionObserver also cancels deferred taps, as docs/p4-design.md says; test it.
4. **Nits:** XC57-5 where cheap.

The lead re-checks it in the browser (with cache busting) before review. Report to `.tmp/lane-h/report-lh3e.md`.

### LH3f · the LH3e controls each fail a test (lead, 2026-12-07)

Branch `p4/holo`, base LH3e as committed (191dd56 before the rebase). Built on the Bravo in a lane clone, work left uncommitted. Evidence: `.tmp/lane-h/evidence-lh3f/agy-75.md` (review 75: FAIL on F1 and F2; scope, security, migration, privacy and every LH3d control pass; the LH3e cross-check was clean). Tests only, except item 3.

1. **The off-screen branch of `refresh()` (blocking; F1).** Reverting `holo-view.js` `refresh()` to `if (!active()) { stop(); return; }` survives every test. Add a test where the stage is off screen but displayed, an interaction calls `refresh()` (a card or list action, the path the review names), and the list or card must update.
2. **`foldHoloEvidence` compares `lastObserved` (blocking; F2).** Removing `&& prior.lastObserved === node.lastObserved` survives. Add the test the review describes: a stale freeze with unknown `staleSince`, a newer observation folded while hidden, and the resumed layout must not keep the old clock.
3. **Return from a hidden page with the stage off screen (minor; F5, a small production fix allowed).** The `visibilitychange` handler checks `!active()` on return, so a displayed list stays stale until the next update. Make the return refresh the DOM whenever Holo is displayed, through the same path as item 1. RED first.
4. **Minors F3 and F4:** a test that the observer hide handlers clear `stillTimer` at once (not after its 5 s expiry), and tests for the three defensive clock guards where they are reachable through the view; where one is reachable only through the direct API, say so.

**Memory rule (lead, after out-of-memory kills during reviews):** run every node command inside `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time, mutants one after another. Report to `.tmp/lane-h/report-lh3f.md`.
