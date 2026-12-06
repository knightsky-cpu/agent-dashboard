# P4 lane P · pass LP5b: review fixes for LP5

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base `f37ed23` (LP5). `AGENTS.md`, `docs/briefs/p4-lane-p.md` and `docs/briefs/p4-lane-p-lp5.md` apply; the same files are allowed as in LP5, plus `skill/assets/ops/js/machines.js`, `skill/assets/ops/js/tiers.js`, `skill/assets/ops/js/pipeline.js` and `skill/assets/ops/js/dock.js` for the items below.

The independent review of LP5 failed it on one blocker. The owner's decision stands: the focused views fit the width and scroll vertically at every size; nothing is sized, hidden or compacted from the viewport height. For each item: the six questions (AGENTS.md §3), a regression test seen failing, then the fix.

1. **Blocker F1: `/view/machines` still runs fit-to-height sizing.** `machines.js` `layout()` calls `viewLayout('machines', innerWidth, innerHeight)` and sets the detail level (`data-detail`, compact rows that hide `.nl` and other details) from the viewport height divided into rows. Remove every height-driven decision from the focused machines view: cards always show their normal detail and the page scrolls. Columns may still depend on the width only.
2. **F2: the CSS grid never applies.** `layout()` writes an inline-style `grid-template-columns: repeat(N, …)` from the viewport width, which overrides the new `.mcol.mgrid` auto-fill rule (and would be an inline style written through the CSSOM). Let the CSS auto-fill rule decide the columns in the focused view; do not set columns from JS there.
3. **F3: the graph's tree width only grows.** `fitGraph` passes `tree.scrollWidth` as the content width while `.tr-in` is itself sized to `--tree-width`, so a narrower layout keeps the old width. Measure the tree's natural width independently of the width you set, so it shrinks and grows correctly on rotation and fold.
4. **F4 (nit): Max (F) in the scrolling graph view** has no visible effect but still marks the header strip inert and moves focus. In the focused graph view, either drop Max or make it do something visible; do not leave inert content behind.
5. **F5 (nit): pipeline's leftover height share.** `pipeline.js` still writes `--ah` from `viewLayout(innerWidth, innerHeight)` in the focused view, where it no longer has any effect. Remove the height-driven part there.

Keep `/ops`, `/view/terminal`, the no-inline-style and nonce rules, and the stale and honesty rules exactly as they are. The full review is in `.tmp/lane-p/review-lp5.txt` (copied there by the lead).

Report to `.tmp/lane-p/report-lp5b.md`. Verification as in `docs/briefs/p4-lane-p.md`.
