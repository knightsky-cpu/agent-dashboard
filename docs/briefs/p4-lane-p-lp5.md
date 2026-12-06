# P4 lane P · pass LP5: focused views fit the width and scroll vertically (owner request, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base `main` at the commit the lead names. `AGENTS.md` and `docs/briefs/p4-lane-p.md` apply. Files you may change: `skill/assets/ops/*.css`, `skill/assets/ops/js/views.js`, `skill/assets/ops/js/main.js` and `skill/assets/ops/js/ui-state.js` (only where the fit logic lives), the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md` to keep it true.

The owner uses the focused views (`/view/machines`, `/view/pipeline`, `/view/graph`, `/view/accounts`) in the Lab Ops iPhone app, where each tab is a web view, on an iPhone Duo folded and unfolded, in portrait and landscape. Today every focused view is fit-to-screen: `html` and `body` have `overflow-y: hidden`, and each region gets a share of the height with its own small inner scroller. On `/view/pipeline` at 382×562 the role cards sit in a 187 px scroller holding 1,170 px of content, and the run log in an 84 px one, so the cards cannot be read.

**Owner decision: the focused views always fit the width and scroll vertically, at every size and orientation. Fit-to-screen (fit-to-height) is removed from them.**

1. **The page scrolls vertically.** `html`/`body` scroll; no region gets an inner vertical scroller sized from the viewport height. Each region takes its natural height and the regions follow in reading order (on pipeline: Agent Activity, then the role cards, then the run log). The run log may keep its own maximum height (about 60% of the viewport), because it can hold hundreds of rows. The header strip may stay at the top.
2. **Everything fits the width.** Nothing scrolls sideways at any width from 320 px up; cards and columns wrap or stack to fit.
3. **The graph view** (Tree and Ring) sizes its drawing to the available width and a sensible height derived from the width, inside the scrolling page, rather than from the viewport height.
4. Remove the now-unused fit-to-height machinery for the focused views (the `data-fit` sizing), or leave it inert; keep any tests that still apply and update the ones that pin fit-to-screen. `/ops` already scrolls as a page: leave it. `/view/terminal` is a static link page: leave it.
5. Keep the existing rules: no inline styles, nonce CSP untouched, the stale and honesty rules, keyboard shortcuts.

Testing: layout is checked visually by the lead at 382×562 and 562×382 (folded), 669×786, 786×669 and 951×669 (unfolded), and 1440×900 (exception granted for the visual part). Still add source tests in the style of `tests/js/ops-responsive.test.mjs`: the focused-view rules never set `overflow: hidden` on `html`/`body`, never give a region a viewport-height inner vertical scroller (the run log's cap excepted), and never allow horizontal page overflow.

Report to `.tmp/lane-p/report-lp5.md`. Verification as in `docs/briefs/p4-lane-p.md`.
