# Run Log · its own page (lane RL, Charlie; lead, 2026-12-07)

Owner, 2026-12-07: the Run Log on the Pipeline page "jumps too much to read". After the lead's reproduction, the owner chose to give the **Run Log its own page**. `/view/runlog` is approved (AGENTS.md section 7, second exception).

Lead reproduction (Lab Ops app in the Duo simulator, inner screen portrait 669 x 951, dev server with an event every 2 s, main at d73d1b9):
- With the log fully in view and no touch, a `collector.reset` event moved the page up about 460 pt.
- Afterwards the page could not scroll far enough to show the log: only its header and one row sat above the app's tab bar.

Five earlier web-only fixes (LP9 to LP10e) passed in Chromium and still jumped in the iOS web view, because the log shared one long, changing document with the role sections. This pass separates them.

Branch `p4/runlog`, base main as the lead names it. Built on the Charlie in a lane clone, work left uncommitted. Files:
- `skill/scripts/ops_routes.py`: add `runlog` to `AREAS` only. No other server change: same Host and key checks, GET only, no new port or bind.
- `skill/assets/ops/js/views.js`: a `runlog` plan, and the pipeline plan without its log region.
- `skill/assets/ops/js/panels.js`, `skill/assets/ops/panels.css`, `skill/assets/ops/js/main.js` (only what the new view needs, plus keeping page anchoring away from the log).
- `skill/assets/ops/pipeline.css` (only if the log's removal needs it).
- The Python and JS tests for these.

Read first: `docs/p4-design.md` (the focused views and tiers), `ops_routes.py` and its tests, `views.js`, `panels.js`, and `main.js`'s `keepPlace` and `readerAnchor`.

## Pass RL1

1. **`/view/runlog` (blocking).**
   - A focused view with the same strip header as the other `/view/*` pages, and the Run Log filling the rest of the viewport (respecting the safe areas) with its own scroll.
   - The feed runs with events on, as on Pipeline.
   - The rows keep today's content and the inspector on tap.
   - The Hide toggle is not needed on this page.
2. **Pipeline drops its log, and the two pages link to each other (blocking).**
   - `/view/pipeline` no longer shows the Run Log region. `/ops` keeps its side panel unchanged.
   - The Pipeline strip header gets a "Run Log" button that opens `/view/runlog` in the same window. The Run Log strip header gets a "Pipeline" button back.
   - Both links are built with the existing key helper (`withKey`), so `?k=` is kept. They are plain same-origin navigations: the Lab Ops app already loads same-origin pages in place, so the app needs no rebuild (owner, 2026-12-07).
3. **Reading position is held inside the log (blocking), on `/view/runlog` and in the `/ops` side panel.**
   - When the reader has scrolled away from the newest row, new rows never move the rows on screen: keep the top visible row at the same offset.
   - A small "N new" button appears; activating it scrolls to the newest and clears the count.
   - At the newest (scrollTop near 0), new rows appear live as today.
   - A feed reset (`collector.reset`, reload, history replay) keeps the position when the anchored row still exists. If it does not, go to the newest and say so.
   - `role="log"` stays, and the button has a clear label.
4. **Routes test (blocking).** `ops_routes.py` serves `/view/runlog` behind the same checks as the other areas. An unknown area still returns 404.

## Tests and rules

- RED first for every behaviour:
  - the route and its 404 neighbour;
  - the view plan, the log region gone from Pipeline, and both header links carrying the key;
  - the held position under new rows, at the newest, and after a reset with and without the anchored row;
  - the "N new" count and its button.
- Exception granted: pure CSS geometry is "pending visual inspection". The lead checks it in the Lab Ops app in the Duo simulator (inner portrait and landscape, outer screen) and in a browser at 1440 x 900 before review.
- Every new control gets a test that fails when it is broken. List them with their mutants.
- Python: standard library and `unittest`, `python3 -I`, 3.9 syntax.
- **Memory rule:** run node as `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time. Tests themselves must not call `timeout` or `ulimit` (macOS has no `timeout`).
- No change to the Lab Ops app: the links above replace a native entry for now.

Report to `.tmp/lane-rl/report-rl1.md`.

## Pass RL1b (tests only): kill the review's surviving mutants

Review 93 of RL1 (553b137) found the production code correct and complete; it failed only because tests let named-control mutants survive. RL1b changes **only `tests/js/ops-runlog.test.mjs`** (and, if a fixture is truly needed, other files under `tests/`). No production change: if a test cannot be made to fail against a mutant without changing production code, stop and report.

For each mutant below, apply it in a scratch copy under `.tmp/lane-rl/`, show the full Node suite passing with it (the gap), add the assertion, then show the new test failing against the mutant and passing on the real code.

Blocking:
1. **Links carry only the key (control 3).**
   - M3b: `main.js` passes `p => p + search` instead of `shared.withKey` to `viewLinkHTML`. Test with a search string holding other parameters (for example `?x=1&k=…` and `?x=1`): the link keeps `k` only.
   - M3g: `views.js` also gives a peer link to a view other than pipeline/runlog. Test that machines, graph, terminal and accounts get no peer link.
2. **Back at the newest, held rows render (control 4).** M4f: scrolling back to the top clears the count but never renders the held rows. Assert the held event's row is in the log after `scroll(0)`.
3. **Count and hold across resets and replays (control 5).**
   - M5f: the count resets to 0 when a replay generation changes. Assert the "N new" text during and after a replay.
   - M5c: `resetPending` never clears after the replay finishes. Assert a later live eviction keeps the held position instead of jumping to the top.
   - M5i: `flashAfter` keeps the old maximum after a reset whose ids restart lower. Assert new events after such a reset are counted.

Minor (do them too):
4. M5d: a `gap` break row is not treated like `collector.reset`. Add a gap row test. M4g: anchor on a partly visible top row (`bottom > top`), not the next fully visible one.
5. M4k, M4l: collector off while scrolled away from the newest.
6. M5g (storeId-only snapshot change, lastId unchanged), M4o (`logn` updates while held), M5j (the log status clears on later renders). M3f (`esc()` on the link) may stay as a note: `withKey` already encodes those characters.

Report each mutant with its before and after results. Memory rule and tests rules as in RL1. Report to `.tmp/lane-rl/report-rl1b.md`.

## Pass RL1c (tests only): review 94's last survivors

Review 94 (RL1 + RL1b at 2e5a552) killed all of review 93's mutants and found production sound. Two blocking and two minor mutants survive. Same rules as RL1b, **only `tests/js/ops-runlog.test.mjs`**, before and after shown for each:

1. **R1 (blocking)** `panels.js:254`: `scrollTop <= 2` weakened to `=== 0`. Return near the top (`scroll(1)` and `scroll(2)`) with held rows: the held rows render, the count clears and the button hides. Also assert `scroll(3)` keeps holding.
2. **R2 (blocking)** `main.js:50`: drop `next.lastId < state.lastId`. A snapshot that lowers `lastId` with `storeId` unchanged (and with `storeId` null) starts a replay: the generation advances and the replay is pending.
3. **R3 (minor)** `main.js:50`: drop `state.storeId !== null &&`. The first snapshot (`storeId` null to a value) does not start a replay.
4. **R4 (minor)** `panels.js:247`: `flashAfter` falls back to 0 after an empty replay. Assert the first lower-id batch after an empty replay is highlighted as new.

R5 (the unused `select` helper) stays a note. Report to `.tmp/lane-rl/report-rl1c.md`.

## Pass RL1d (tests only): review 95's survivors and a full condition sweep

Review 95 (RL1 to RL1c at 9451c9d) killed every review 93 and 94 mutant and found production sound. Four survive. Same rules as RL1b, **only `tests/js/ops-runlog.test.mjs`**:

1. **R95-1 (blocking)** `panels.js:254`: drop `&& newCount`. With nothing held, scrolling to 1 or 2 must neither redraw the log nor snap it back to 0.
2. **R95-2 (blocking)** `panels.js:218`: `scrollTop > 2` weakened to `>= 2`. At `scroll(1)` and `scroll(2)` with nothing held, new rows render live (no "N new"); at `scroll(3)` they are held.
3. **R95-3 (minor)** `panels.js:228`: drop `anchor &&`. At the newest with a replay pending, the reset state renders live (no frozen rows, current total).
4. **R95-4 (minor)** `panels.js:189`: assert the reset announcement keeps `role="status"`.

5. **The sweep, so the next review finds nothing new.** For every condition the RL1 commit adds or changes in `panels.js`, `main.js` and `views.js` (each comparison, each `&&` and `||` operand, each ternary, each early return, and each ARIA or role attribute the brief names), apply these mutants in a scratch copy:
   - flip each boundary (`<` ↔ `<=`, `>` ↔ `>=`);
   - negate each comparison;
   - drop each `&&` or `||` operand;
   - replace each early return with fall-through.

   Any mutant that survives the full Node suite and is not equivalent gets a test that kills it. List every mutant in the report as killed, killed by your new test, or equivalent (with a one-line reason). Skip M3f and R5 (the allowed notes).

Report to `.tmp/lane-rl/report-rl1d.md`.
