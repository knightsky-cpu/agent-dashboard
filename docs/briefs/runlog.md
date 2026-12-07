# Run Log · docked on Pipeline, readable while live (lane RL, Charlie; lead, 2026-12-07)

Owner, 2026-12-07: the Run Log on the Pipeline page "jumps too much to read". The owner chose a **docked panel**.

Lead reproduction (Lab Ops app in the Duo simulator, inner screen portrait 669 x 951, dev server with an event every 2 s, main at d73d1b9):
- With the log fully in view and no touch, a `collector.reset` event moved the page up about 460 pt.
- Afterwards the page could not scroll far enough to show the log: only its header and one row sat above the app's tab bar.

Five earlier web-only fixes (LP9, LP10, LP10b, LP10c, LP10e) passed in Chromium and still jumped in the iOS web view, because the log sits at the bottom of one long document whose height changes on every refresh. So this pass changes the layout and does not tune scroll anchoring.

Branch `p4/runlog`, base main as the lead names it. Built on the Charlie in a lane clone, work left uncommitted. Files: `skill/assets/ops/js/panels.js`, `skill/assets/ops/panels.css`, `skill/assets/ops/js/views.js` (the pipeline plan only), `skill/assets/ops/pipeline.css` (only the space the roles leave for the dock), `skill/assets/ops/js/main.js` (only if the page anchoring must skip the docked log), and `tests/js/`. Read first: `docs/p4-design.md` (the page and the tiers), the current panels and pipeline code and tests, and `main.js`'s `keepPlace` and `readerAnchor`.

## Pass RL1

1. **The log is docked to the bottom of the screen on `/view/pipeline` (blocking).**
   - The panel is fixed to the viewport bottom, above the bottom safe area (`env(safe-area-inset-bottom)`), so page height changes never move it.
   - It has its own scroll. Its height is a fixed share of the viewport (about 40 percent; pick a value for the Duo inner and outer screens and say why).
   - The role sections scroll above it, and the page reserves bottom space equal to the dock, so no card is ever hidden behind it.
   - Hide collapses it to its header strip, and the reserved space shrinks to match. The existing `logCollapsed` state persists.
   - `/ops` keeps its current side panel. Only the focused Pipeline view docks.
2. **Reading position is held inside the log (blocking).**
   - When the reader has scrolled away from the newest row, new rows never move the rows on screen: keep the top visible row at the same offset.
   - A small "N new" control appears; activating it scrolls to the newest and clears the count.
   - At the newest (scrollTop near 0), new rows appear live as today.
   - A feed reset (`collector.reset`, reload, history replay) keeps the position when the anchored row still exists. If it does not, go to the newest and say so in the count.
   - Keyboard and screen readers: the control is a button with a clear label, and `role="log"` stays.
3. **Nothing else moves (blocking).** Page-level anchoring (`keepPlace`) must not fight the dock: the docked log and its rows are not anchors. The role pop-outs, the inspector, the Activity strip and selection behave as today.

## Tests and rules

- RED first for every behaviour you can test in Node:
  - the dock structure and the classes the CSS relies on;
  - the reserved space following the collapsed state;
  - the held position under new rows, at the newest, and after a reset with and without the anchored row;
  - the "N new" count and its button.
- Exception granted: pure CSS geometry is "pending visual inspection". The lead checks it in the Lab Ops app in the Duo simulator (inner portrait and landscape, outer screen) and in a browser at 1440 x 900 before review.
- Every new control gets a test that fails when it is broken. List them with their mutants.
- **Memory rule:** run every node command as `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time. Tests themselves must not call `timeout` or `ulimit` (macOS has no `timeout`).
- Never change `live.py`, `hub_store.py`, routes, ports or host checks.

Report to `.tmp/lane-rl/report-rl1.md`.
