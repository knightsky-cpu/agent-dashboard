# P4 lane P · pass LP6b: the Agent Activity bus joined to its ports again (lead, from the LP6 visual check, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base: LP6 as committed (the lead names the hash). `AGENTS.md`, `docs/briefs/p4-lane-p.md`, `p4-lane-p-lp5.md`, `p4-lane-p-lp5b.md` and `p4-lane-p-lp6.md` apply. Files you may change: `skill/assets/ops/pipeline.css`, `skill/assets/ops/js/pipeline.js`, the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md`.

LP6 made each port a real button (keep that), but moved the buttons into a separate wrapping grid under the canvas and stopped drawing the chips in the canvas. The result, seen by the lead on `/view/pipeline`:
- At 951×669 the rail is 927×44 px and the whole trunk-and-lane drawing is squeezed into a small blob at its left edge; the 15 port buttons sit as a separate row below it, joined to nothing.
- At 382×562 the drawing fills the width, but it is a separate strip of lines above a grid of boxes; nothing shows which lane or junction belongs to which port.

The owner asked for the bus to be "expandable and collapsable to its current view", so the expanded bus must read as it did before LP6: **each port box sits on the bus, with its machine lane and the trunk drawn into it**, and the drawing uses the full width.

1. **Joined.** Every port button sits exactly where its junction is drawn: the lane and trunk lines meet the button's edge. Do this either by positioning the buttons over the drawn chip rectangles (through the CSSOM, as `flash()` already does; no `style=` attribute) or by drawing the junctions from the buttons' measured positions. Recompute on resize, on the rail's ResizeObserver and when the ports change.
2. **Fills the width** at every width from 320 px up, folded and unfolded, both orientations. No squeeze at the left, no horizontal page overflow, nothing sized from the viewport height (LP5's rule).
3. **Tappable.** Each port's hit area is at least 24×24 CSS px (WCAG 2.2 target size) at every width, and 44×44 where the width allows. If one row of ports cannot give 24 px each at narrow widths, wrap the ports into more rows and draw the bus per row, or use the existing vertical arrangement; either way each row's ports stay joined to the lines.
4. **Everything LP6 added keeps working:** the port buttons' labels and `aria-haspopup`, the pop-out card and its focus return, the pulse on observed events only (stale never animates), inferred ports dashed orange with "≈", the collapse to one summary line, and the `/ops` pipeline panel.

Tests (Node's runner, RED first): the port buttons' positions match the drawn junction geometry (with a fake canvas and rail size, at a wide and a narrow width); the hit area minimum; no `style=` attribute introduced; the LP6 tests still pass. The lead checks the layout visually at 382×562, 562×382, 669×786, 786×669, 951×669 and 1440×900.

Report to `.tmp/lane-p/report-lp6b.md`. Verification as in `docs/briefs/p4-lane-p.md`.
