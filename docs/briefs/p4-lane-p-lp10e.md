# P4 lane P · pass LP10e: the reader-place correction only where the browser has no scroll anchoring (lead, 2026-12-07)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base: LP10c, as committed and named by the lead. LP10d is parked on another branch and is not part of this pass. `AGENTS.md`, `docs/briefs/p4-lane-p.md` and the LP7 to LP10c briefs apply. Files you may change: `skill/assets/ops/js/main.js`, `skill/assets/ops/chrome.css`, the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md`.

**Owner decision (2026-12-07): ship LP10c, limited to browsers without native scroll anchoring, and drop LP10d.** Echo review 40 passed LP10c, and the lead's browser check showed that it fixes the owner's bug: the Run Log stays put at the bottom of `/view/pipeline`. Its remaining limits are rare mid-page cases. Chromium and Firefox handle those cases natively, so LP10c must not turn their native anchoring off.

1. **Correct only where native anchoring is missing (blocking).**
   - Decide once, at load: `const nativeAnchoring = !!(window.CSS && CSS.supports && CSS.supports('overflow-anchor', 'auto'))`.
   - When it is true, `keepPlace(fn)` just calls `fn()`: no measuring and no scrolling. The browser's own anchoring applies.
   - When it is false, as in iOS WebKit, LP10c's behaviour is unchanged.
   - Remove `overflow-anchor:none` from `:root` in `chrome.css`. Browsers without the property ignore it anyway.
   - Tests:
     - with `CSS.supports` returning true, a frame, a subscriber dispatch and an accounts poll repaint make no rect reads and no scroll calls;
     - with it returning false, or with no `CSS` object, every existing LP10 to LP10c scroll test still passes unchanged (run the suite in that mode);
     - the stylesheet no longer sets `overflow-anchor`.
2. **Document it** in `docs/p4-design.md`: native anchoring is preferred, the JS correction is the fallback for WebKit, and the known WebKit limits are listed (cross-check X32-place-1 to X32-place-4).

Keep everything else unchanged. Report to `.tmp/lane-p/report-lp10e.md`. Verification as in `docs/briefs/p4-lane-p.md`. The lead re-checks it in a browser with native anchoring both on and off before merging and deploying.

## Owner decision after the lead's browser check (2026-12-07)

LP10e was built but is not shipped. The lead checked it in Chromium, where native anchoring is on: a reader at the Run Log at the bottom of `/view/pipeline` was pushed down 509 px at 846 wide and 377 px at 1440 wide when the Plan role grew. It held at 382 wide. With native anchoring off, LP10c held at every width. Native anchoring has no rule for staying at the bottom.

The owner chose to ship LP10c on every browser: `:root{overflow-anchor:none}` stays, and `keepPlace` corrects on every browser. X32-place-1 to X32-place-4 are accepted limits on every browser. LP10d stays parked. The LP10e diff and report are kept in the lead's evidence and are not on any branch.
