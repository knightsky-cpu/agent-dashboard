# P4 lane P · pass LP8: the Graph tab's expanded view comes back (owner report, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base: LP7 as committed (the lead names the hash). `AGENTS.md`, `docs/briefs/p4-lane-p.md` and the LP5 to LP7 briefs apply. Files you may change: `skill/assets/ops/dock.css`, `skill/assets/ops/chrome.css` (only rules for the focused graph view), `skill/assets/ops/js/dock.js`, `skill/assets/ops/js/views.js` (only the graph frame), `skill/assets/ops/js/main.js` (only the F/Escape handling for the graph view), the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md`.

The owner uses the Graph tab (`/view/graph`) in the Lab Ops iPhone app. Before LP5 it had a maximise control (the Max button and the F key) that expanded the graph to fill the screen, with Escape to return. LP5 and LP5b removed it on the focused graph (`fill`: Max hidden, F ignored, `max` mapped back to `expanded`) because the focused views now fit the width and scroll vertically. The owner asked for it back: "my expanded view of the graphs is gone".

1. **Expand is back on `/view/graph`.** A visible Max (expand) button in the graph header, at least 44 × 44 px, plus the F key, opens the expanded view. The same button (then labelled as exiting, with `aria-pressed`) and Escape both return to the page view. The expanded view fills the visible screen (width and height, inside the safe areas), as the maximised dock does on `/ops`, for both Tree and Ring, and the T and R keys and the Tree/Ring switch keep working inside it. The page behind does not scroll while it is open, and the page returns to the same scroll position on exit (as LP7 does for the open card).
2. **The page view is unchanged.** Without expanding, `/view/graph` stays as LP5 left it: fits the width, scrolls vertically, nothing sized from the viewport height. Expanding is the one user-chosen exception to that rule, and only while it is open. The state is remembered like the dock state on `/ops` is today, but opening `/view/graph` must never start expanded unless the owner left it expanded there.
3. **`/ops` is unchanged**, including its own Max, G and Escape behaviour and the Escape order from LP6c (pop-out, inspector, maximised dock, role focus).
4. **Escape order on `/view/graph`:** inspector first, then the expanded view.

Keep the security and honesty rules (no `style=` attribute, `esc`, `hex`, nonce CSP, no new network call or storage key beyond the existing UI-state record), and the keyboard shortcuts.

Tests (Node's runner, RED first; each fix gets a regression test that fails on the base): the Max button is present and labelled on `/view/graph`; the button and F open the expanded view and the button and Escape close it; Tree/Ring switching inside it; the page scroll lock and restore; the page view still has no viewport-height sizing; `/ops` max/G/Escape behaviour unchanged. The lead checks visually at 382×562, 669×786, 786×669 and 1440×900.

Report to `.tmp/lane-p/report-lp8.md`. Verification as in `docs/briefs/p4-lane-p.md`.
