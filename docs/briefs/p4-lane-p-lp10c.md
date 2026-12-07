# P4 lane P · pass LP10c: the anchor search is scoped, cheap and survives grids, scrollers and removals (lead, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base: LP10b as committed (the lead names the hash). `AGENTS.md`, `docs/briefs/p4-lane-p.md` and the LP7 to LP10b briefs apply. Files you may change: `skill/assets/ops/js/main.js`, `skill/assets/ops/js/accounts-panel.js`, `skill/assets/ops/js/accounts-slot.js`, the matching `tests/js/ops-*.test.mjs` (including `ops-dom-shell.test.mjs` where item 1 needs it), and `docs/p4-design.md`. This is a fix: answer the six questions and give every item a regression test that fails on LP10b.

The owner's own case (a reader at the Run Log at the bottom of `/view/pipeline`) is fixed by LP10b. The lead checked it in a browser with anchoring off at 382×562, 704×786 and 1440×900. Echo review 36 (`.tmp/lane-p/evidence-lp10b/agy-36.md`) and the lead's cross-check (`.tmp/lane-p/evidence-lp10b/crosscheck-lp10b.json`) found the following. The tests must use the real layouts: the CSS grids of `.pl-cols` and `.board`, the `.log` scroll box, and the accounts slot as production mounts it.

1. **The accounts repaint is really wrapped (blocking; review 36 F1, F8).** `accounts-slot.js` passes `keepPlace` through to the panel. The panel's first async paint, its poll paints and its cooldown paint all go through it. Test through `accounts-slot.mountPanel`, as `/ops` and `/view/accounts` mount it, never by calling the panel directly.
2. **Grid columns stretched by `align-items: stretch` do not trap the search (blocking; F2).** When descending into a container that spans the reader line, look at every child that spans the line, not only the first. Take the first visible keyed or stable descendant at or below the line in document order. A stretched column with no visible content below the line is skipped. Tests use the real `.pl-cols` grid at 704 and 1440 with a short `plan` column next to a long `build` column, and the real `.board` grid on `/ops` at 1180 px and wider.
3. **Never anchor inside an inner scroller, and re-find inside the anchor's own container (blocking; F3).**
   - A candidate's visibility counts clipping by every ancestor that scrolls or clips: a log row hidden below the `.log` box is not visible, even though its rect runs down over the panels below it (cross-check X28-2). Candidates inside an element that scrolls itself are never anchors. That includes `.log` and anything with computed `overflow-y` of auto or scroll and a scrollHeight larger than its clientHeight; its stable container, such as `.pn-log`, is used instead.
   - The keyed re-find searches inside the recorded stable container first, then the whole app. It accepts a match only if that match's stable container is the same one.
   - Tests: the `/ops` case where an expanded machine card and the Run Log both carry the same `data-ev`, which must not jump; and new events prepended inside `.log` while `.pn-log` spans the line, where the window must not scroll.
4. **An anchor that disappears hands over to the next visible item (minor; the lead's browser finding, F4).** Record an ordered chain: the anchor, then up to four of the next visible keyed items in the same stable container, each with its own top, then the stable container. After the render, use the first entry that still exists in the same container. Tests:
   - the first visible card is removed, and the next card stays at its screen position (the lead saw 136 px become 4 px);
   - a card that moves to another role does not pull the page across roles.
5. **The bottom rule acts only when the page grew (minor; F5).** Remember `scrollHeight` before the render, and keep a bottom reader at the bottom only when the page grew. When it shrank, the browser's own clamp decides. A frame with no height change never scrolls, including during iOS rubber-band overscroll and 1 to 2 px short of the bottom. Tests cover both.
6. **Cheap enough for a phone (minor; F6).**
   - `dispatch()` measures only when there are subscribers.
   - Pulse-only animation frames, where no layout-affecting slice changed, do not measure.
   - Candidates come from one `querySelectorAll` in document order, with no sort and no `compareDocumentPosition`.
   - Filter by `getBoundingClientRect` visibility before calling `getComputedStyle`.
   - Measure `readerAnchor` with 50 agents, 200 log rows and the ports in the test DOM, and report the number of rect and style reads per call.
7. **Tests that can fail (minor; F7, X28-4).**
   - Fix the straddle test so the next section is on screen. Show that the mutant `visible.find(n => n.top >= top) || visible[0]` fails a test.
   - Add a test that fails when the rule "keyed items must start at or below the line" is removed: a card that straddles the line grows, and the next card must not be pushed down.
8. **A hostile key can never break the loop (blocking; X28-3).**
   - Test the `window.CSS.escape` path that browsers use, not only the fallback. Values include digits first, newlines, quotes, backslashes and `]`.
   - Build the re-find selector so it always parses, or look the key up without a selector (match `getAttribute` over the container's keyed items).
   - A failing lookup falls back to the chain; it never throws out of `keepPlace`, `dispatch` or the frame.
   - The harness must parse selectors the way a browser does, or the test must not depend on selector parsing.

Keep everything else unchanged. Report every mutant you apply and which test kills it. Report to `.tmp/lane-p/report-lp10c.md`. Verification as in `docs/briefs/p4-lane-p.md`. The lead re-checks it in a browser with anchoring off at the three sizes, on `/view/pipeline`, `/ops` and `/view/machines`.
