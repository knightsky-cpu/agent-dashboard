# Web fixes · cards stack in their own columns (lane FX, Bravo; lead, 2026-12-07)

Owner, 2026-12-07: before the terminal and the native app, fix the web app. Expanding a card must not move or stretch cards beside it; stacked cards on every page sit tight with the same spacing. Owner on the bug: "the weird spacing on the cards affects both left and right sides and all cards, machine and agent cards". The Run Log is lead work (it needs the Lab Ops app in the iOS Simulator), not this lane.

Lead reproduction (dev server, synthetic fixture, 704x786, `/view/machines`): the cards sit in a row-based grid (`.mcol.mgrid`, machines.css:10). Expanding Alpha grows its row from 109 to 435 px, so a 326 px hole opens under Bravo and Charlie and Delta move down together. In the 521-1180 px stack (machines.css:69) the expanded card also spans the full row (`grid-column:1/-1`) and the row stretches (`align-items:stretch`).

Branch `p4/web-fixes`, base main as the lead names it. Built on the Bravo in a lane clone, work left uncommitted. Files: `skill/assets/ops/machines.css`, `skill/assets/ops/js/machines.js`, `skill/assets/ops/pipeline.css`, `skill/assets/ops/js/pipeline.js` (layout code only: lane P2b is changing its hook lines at the same time, so keep edits there small and separate), and `tests/js/`. Read first: `docs/p4-design.md` (the page, the tiers, the Duo sizes), `skill/assets/ops/js/tiers.js` and `views.js`, and the existing layout tests.

## Pass FX1

1. **Machine cards stack per column (blocking).** At every width that shows more than one column, each card belongs to one column and keeps it. Expanding or collapsing a card moves only the cards below it in the same column; cards in other columns keep their position and height. No card stretches to match a neighbour, and no expanded card takes over a full row. Spacing between stacked cards is the grid gap (.75rem, or the tier's own gap) and nothing else. One column (narrow phones) stays as it is. Card order: column assignment is deterministic and stable while data refreshes (a card never hops columns because another card grew); say the rule in the report and keep reading and keyboard order sensible.
2. **Pipeline agent cards stack the same way (blocking).** In every pipeline arrangement (role columns, band, role-focused, `/ops`), cards stacked in a role sit tight from top to bottom with the same spacing rule as the machine cards: no stretched cards, no empty slots, no uneven gaps from the row layout or from the per-role event line. Measure the gap between every pair of stacked cards with synthetic data of different card heights (busy, idle, inferred, waiting, an expanded card if the arrangement has one) and report the numbers before and after.
3. **Role columns (now a fix: see the FX1 addendum below).** The owner wants the Plan, Build, Review, Merge and Human approval columns fixed. Survey them at the Duo sizes and at 1440 x 900 and report every layout defect you can show with numbers (overlap, clipping, misaligned headers, uneven column widths, cards wider than their column). Fix nothing in item 3 unless the lead adds the owner's specifics to this brief while you work.

## FX1 addendum: the owner's screenshots (lead, 2026-12-07)

The owner sent screenshots from the Lab Ops app on the Duo, inner screen portrait (about 704 pt wide), with real data. Described here without the real names:

- **Pipeline, role sections (item 3 is now a fix, blocking).** The role sections are laid out in rows. Row 1: Plan (one column, 3 cards) beside Build (spanning two columns, about 18 cards in a two-column card grid). Row 2: Review, Merge and Human approval. Two defects:
  1. Under the short Plan column there is an empty area as tall as the whole Build list, because Review cannot start until the row ends.
  2. Worse, after Build's last card and its "No recent events" line there is about 1,000 pt of empty space before the Review row starts. The row is much taller than anything in it. Lead hypothesis, to confirm or refute with measurements: the row's height comes from the Build section's intrinsic size, computed as if its card grid were one column wide (about twice its real height), not from the laid-out two-column height.
  Lead finding after the addendum: at 520-899 px the pipeline is in band mode, and `pipeline.css:68` gives the role grid `grid-template-rows:repeat(2,minmax(0,1fr))` with areas "plan build build" / "review merge approval". Two equal fr rows force row 1 to the height of row 2. In the owner's data Review has 18 agents in one column, taller than Build's two-column list, so row 1 is stretched and the blank opens after Build. Confirm this by measurement before relying on it; the intrinsic-size hypothesis above is the second candidate.
  Fix: role sections stack tight per column like the cards in item 1; a section that spans columns never leaves a row taller than its laid-out content; a later role moves up under a shorter one. Keep the role order readable (Plan, Build, Review, Merge, Human approval) and the role numbers visible. Reproduce first with synthetic data of the same shape (one role with 3 cards, one with 18, three short roles) at 704 x 786 and 786 x 669, and report the empty heights before and after.
- **Machines (item 1 confirmed on the phone).** With the first card expanded, the right column's first card stays short and a gap as tall as the expanded card opens under it before the second row; expanding the right card instead opens the same gap on the left.

## Tests and rules

- RED first for every behaviour you can test in Node: column assignment, the column a card keeps after an expand and a data refresh, the DOM structure the CSS relies on. Exception granted: pure CSS geometry that Node cannot measure is "pending visual inspection"; the lead checks it in a browser at 382x562, 704x786, 786x669 and 1440x900 before review. Say which items rely on it.
- Every new control gets a test that fails when it is broken; list them with their mutants.
- **Memory rule:** run every node command as `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time, mutants one after another. Run the full Node suite and the Python suite at the end.
- Never change `live.py`, `hub_store.py`, routes, ports or host checks.

Report to `.tmp/lane-fx/report-fx1.md`.

## Pass FX1b · FX1 fixes from review 84 (lane FX, Bravo; lead, 2026-12-07)

Base FX1 as committed (632c699, on `p4/web-fixes`; the lead names the rebased hash). Evidence: `.tmp/lane-fx/evidence/agy-84.md` (review 84: FAIL; scope, privacy and the core design passed). Same files as FX1.

1. **No empty columns after a refresh (blocking; F1, production fix).** When every card assigned to a column leaves, no empty column container remains: the remaining cards keep their columns where possible, and a gap never shows as a blank strip. Choose the simplest stable rule (for example: drop empty groups, or reassign ordinals once a bucket empties), state it, and test both the machines page and the pipeline cards and role columns, RED first.
2. **Track counts follow the CSS (blocking; F2, F3).** Tests with other track counts (1, 3, 4) for `.pl-cols` and `.cards`, so a hard-coded count fails.
3. **Resizing re-columns (blocking; F4, F5).** A test that changes the computed tracks and fires the pipeline `ResizeObserver` without calling `resize()`, and one that calls the machines `handle.resize()` across a track change.
4. **Minors (F6, F7):** source-contract assertions for the band tracks (1fr 2fr) and `.pl-cols` `align-items:start`; a test that repeated `columns()` calls keep the same column elements.

Show each review 84 mutant (M3c, M3d, M7, M8, M9, M13, M14) and the test that kills it. Tests and rules as in FX1. Report to `.tmp/lane-fx/report-fx1b.md`.

## Pass FX1c · FX1b fixes from review 86 (lane FX, Bravo; lead, 2026-12-07)

Base FX1b as committed (1dc5a22, rebased on main; the lead names the hash). Evidence: `.tmp/lane-fx/evidence/agy-86.md` (review 86: FAIL; every review 84 mutant now killed). Same files.

1. **Cards never hop columns when few remain (blocking; F1, production fix).** `stackColumns` keeps its bucket count at the CSS track count (`Math.max(1, count)`), never `min(count, nodes.length)`; empty buckets are already dropped. Test the reviewer's cases on both pages: fewer cards than tracks after a refresh, and cards removed from the middle; no card changes column, no stack splits or merges.
2. **Focused roles use one column (blocking; F2).** A test that focusing a role in band mode lays out one column with no empty container; mutant "drop `focused ||`" must fail.
3. **The machines page observes its own element (blocking; F3).** The mock observer records its targets and the test asserts the machines container is observed; deleting `ro.observe(el)` must fail.
4. **Minor (F4):** a source-contract assertion that stack mode keeps `.pl-cols` as a one-column grid.

Show each mutant and the test that kills it. Report to `.tmp/lane-fx/report-fx1c.md`.
