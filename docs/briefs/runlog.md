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
