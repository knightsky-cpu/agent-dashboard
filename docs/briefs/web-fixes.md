# Web fixes · cards stack in their own columns (lane FX, Bravo; lead, 2026-12-07)

Owner, 2026-12-07: before the terminal and the native app, fix the web app. Expanding a card must not move or stretch cards beside it; stacked cards on every page sit tight with the same spacing. Owner on the bug: "the weird spacing on the cards affects both left and right sides and all cards, machine and agent cards". The Run Log is lead work (it needs the Lab Ops app in the iOS Simulator), not this lane.

Lead reproduction (dev server, synthetic fixture, 704x786, `/view/machines`): the cards sit in a row-based grid (`.mcol.mgrid`, machines.css:10). Expanding Alpha grows its row from 109 to 435 px, so a 326 px hole opens under Bravo and Charlie and Delta move down together. In the 521-1180 px stack (machines.css:69) the expanded card also spans the full row (`grid-column:1/-1`) and the row stretches (`align-items:stretch`).

Branch `p4/web-fixes`, base main as the lead names it. Built on the Bravo in a lane clone, work left uncommitted. Files: `skill/assets/ops/machines.css`, `skill/assets/ops/js/machines.js`, `skill/assets/ops/pipeline.css`, `skill/assets/ops/js/pipeline.js` (layout code only: lane P2b is changing its hook lines at the same time, so keep edits there small and separate), and `tests/js/`. Read first: `docs/p4-design.md` (the page, the tiers, the Duo sizes), `skill/assets/ops/js/tiers.js` and `views.js`, and the existing layout tests.

## Pass FX1

1. **Machine cards stack per column (blocking).** At every width that shows more than one column, each card belongs to one column and keeps it. Expanding or collapsing a card moves only the cards below it in the same column; cards in other columns keep their position and height. No card stretches to match a neighbour, and no expanded card takes over a full row. Spacing between stacked cards is the grid gap (.75rem, or the tier's own gap) and nothing else. One column (narrow phones) stays as it is. Card order: column assignment is deterministic and stable while data refreshes (a card never hops columns because another card grew); say the rule in the report and keep reading and keyboard order sensible.
2. **Pipeline agent cards stack the same way (blocking).** In every pipeline arrangement (role columns, band, role-focused, `/ops`), cards stacked in a role sit tight from top to bottom with the same spacing rule as the machine cards: no stretched cards, no empty slots, no uneven gaps from the row layout or from the per-role event line. Measure the gap between every pair of stacked cards with synthetic data of different card heights (busy, idle, inferred, waiting, an expanded card if the arrangement has one) and report the numbers before and after.
3. **Role columns (investigation; the lead adds the owner's details).** The owner wants the Plan, Build, Review, Merge and Human approval columns fixed. Survey them at the Duo sizes and at 1440 x 900 and report every layout defect you can show with numbers (overlap, clipping, misaligned headers, uneven column widths, cards wider than their column). Fix nothing in item 3 unless the lead adds the owner's specifics to this brief while you work.

## Tests and rules

- RED first for every behaviour you can test in Node: column assignment, the column a card keeps after an expand and a data refresh, the DOM structure the CSS relies on. Exception granted: pure CSS geometry that Node cannot measure is "pending visual inspection"; the lead checks it in a browser at 382x562, 704x786, 786x669 and 1440x900 before review. Say which items rely on it.
- Every new control gets a test that fails when it is broken; list them with their mutants.
- **Memory rule:** run every node command as `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time, mutants one after another. Run the full Node suite and the Python suite at the end.
- Never change `live.py`, `hub_store.py`, routes, ports or host checks.

Report to `.tmp/lane-fx/report-fx1.md`.
