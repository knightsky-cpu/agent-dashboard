# P4 lane P · pass LP10d: an anchor inside unkeyed content (lead, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base: LP10c as committed (the lead names the hash). `AGENTS.md`, `docs/briefs/p4-lane-p.md` and the LP7 to LP10c briefs apply. Files you may change: `skill/assets/ops/js/main.js`, `skill/assets/ops/js/dock.js` (item 2 only), the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md`. This is a fix: answer the six questions, and give every item a regression test that fails on LP10c.

Echo review 36's successor, review 40 (`.tmp/lane-p/evidence-lp10c/agy-40.md`), passed LP10c with nits. The lead's cross-check (`.tmp/lane-p/evidence-lp10c/crosscheck-lp10c.json`) confirmed one blocking case, X32-place-1. When the reader line falls inside a role's trace list, inside a "No agents" role, or in the empty part of a stretched band track, `choose()` returns the spanning `.sg` itself, because there is no keyed or stable candidate at or below the line inside it. Its top edge does not move, so a card added to or removed from that role above the reader moves everything the reader sees by a full card row (about 73 px) on `/view/pipeline` at 382 and 704. The cross-check's harness is under `.tmp/xcheck32/` (`r-X32-place-1`, `lens-place/xh/`).

1. **Descend into unkeyed content by position (blocking; X32-place-1, nit X32-place-3).** When a spanning container (a stable container, or a keyed card that straddles the line) has no keyed or stable candidate at or below the line, do not stop at the container:
   - **Descend.** Go down through its element children. At each level take the child that spans the reader line, or else the first child whose top is at or below it. Use it as the anchor.
   - **Record a path.** Describe that anchor as a path from its nearest stable or keyed ancestor. Each step is the class list and the index among siblings with the same tag and classes, for example `.trace` then `li` number 3. After the render, find it again along the same path inside the same ancestor. If the path no longer resolves, use the next entry of the chain.
   - **Fall back.** If no child spans or follows the line inside the container, use the next on-screen candidate after the container in document order.
   - **Keep** LP10c's rules: no anchors inside inner scrollers or clipped regions, the scoped re-find, and the chain.
   - **Tests** use the real `/view/pipeline` structure (`.sg` with heading, `.cards`, `.trace` with `li` rows, the "No agents" line) at 382×562 and 704×786. The reader line sits in a trace, in an empty role, and in a stretched band track. A card row is added and removed above the line in that role, and in an earlier role. The text the reader sees stays still each time. Use the same method for a straddling expanded `.mc` card on `/view/machines`.
2. **Dragging the dock is the user's own action (minor; X32R-1).** A dock drag (dock.js `onMove`) marks its render as the user's, the same way the click-expand path does, so the bottom rule does not scroll the page on every drag frame. Test it on `/ops` with the reader at the end.
3. **Tests that can fail (nits; review 40 F1 to F3, X32R-3).**
   - The initial async accounts paint asserts the kept scroll position.
   - A non-overflowing `.log` is still never an anchor.
   - An ancestor with `position: fixed` excludes its descendants.
   - `.pl-bus` is pinned as a stable container.

Keep everything else unchanged. Report every mutant you apply and which test kills it. Report to `.tmp/lane-p/report-lp10d.md`. Verification as in `docs/briefs/p4-lane-p.md`. The lead re-checks it in a browser with anchoring off at 382×562 and 704×786, with the reader line in a role's trace.
