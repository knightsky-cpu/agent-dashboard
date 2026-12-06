# P4 lane P · pass LP5: folded phone views scroll as one page (owner request, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base `main` at the commit the lead names. `AGENTS.md` and `docs/briefs/p4-lane-p.md` apply. Files you may change: `skill/assets/ops/*.css`, `skill/assets/ops/js/views.js`, `skill/assets/ops/js/main.js` and `skill/assets/ops/js/ui-state.js` (only if the fit logic lives there), the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md` to keep it true.

The owner uses the focused views (`/view/machines`, `/view/pipeline`, `/view/graph`, `/view/accounts`) in the Lab Ops iPhone app, where each tab is a web view. Folded, the tab gives the page about 382×562. Today every focused view is fit-to-screen: `html` and `body` have `overflow-y: hidden`, and each region gets a share of the height with its own small inner scroller. On `/view/pipeline` at 382×562 the role cards sit in a 187 px scroller holding 1,170 px of content, and the run log in an 84 px one, so the cards cannot be read.

1. **At 520 px wide and below, every focused view scrolls as one page.** `html`/`body` scroll vertically. Every region takes its natural height, with no inner vertical scrollers. Regions follow in reading order: on pipeline, Agent Activity, then the role cards, then the run log (the log may keep a sensible maximum height of its own, about 60% of the viewport, since it can hold hundreds of rows). The header strip may stay at the top. Nothing scrolls sideways.
2. **Above 520 px nothing changes.** The unfolded phone, tablets and desktops keep today's fit-to-screen layout and `data-fit` behaviour exactly.
3. `/ops` already scrolls as a page; leave it as it is. `/view/terminal` is a static link page; leave it as it is.
4. Keep the existing rules: no inline styles, nonce CSP untouched, the stale and honesty rules, keyboard shortcuts.

Testing: layout is checked visually by the lead at 382×562 (folded), 669×786 and 951×669 (unfolded), 1440×900 (exception granted for the visual part). Still add source tests in the style of `tests/js/ops-responsive.test.mjs`: at 520 px and below, the focused-view rules do not set `overflow: hidden` on `html`/`body` and do not give regions an inner vertical scroller, and the above-520 px rules are unchanged.

Report to `.tmp/lane-p/report-lp5.md`. Verification as in `docs/briefs/p4-lane-p.md`.
