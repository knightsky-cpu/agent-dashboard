# Brief: header controls clear of the phone's status pill (SA1)

Owner, 2026-12-08. On the iPhone Duo, with the Lab Ops app's "page handles safe areas" setting on, the system's floating status pill (time and Wi-Fi) sits over the top-right corner of the page. It covers:
- **Pipeline:** the header's view switch. Circuit and Run Log cannot be tapped.
- **Graph, expanded view (Holo and Ring):** the top-right expand and collapse button.

The owner's words: "these buttons should be centered in the page header so that this doesnt happen. this is also an issue on the graphs page in the expanded view of both holo and ring."

## Pass SA1 (lane SA; page bar; base main)

Branch `p4/safe-area-header`, worktree `.worktrees/lane-sa`.

**Files:**
- `skill/assets/ops/` CSS and JS for the Pipeline header and the Graph header in normal and expanded views: `views.js`, `pipeline.js`, the Graph and Holo/Ring files, and `chrome.css`, `pipeline.css`, `holo.css` and the like, only where needed;
- `tests/js/`.

No server, route or Python change.

1. **Pipeline header (blocking).** The view switch (Board, Systems, Circuit) and Run Log sit centred in the page header, on every screen. The "PIPELINE LIVE" title may move to its own line above them, or stay left if there is room, but no control may lie in the top-right corner zone.
2. **Graph header, normal and expanded, Holo and Ring (blocking).** The mode switch (Holo, Ring), the counts and the expand or collapse button sit centred, so no control lies in the top-right corner zone. This holds in the expanded (full-screen) view too.
3. **Corner zone (blocking).** The corner zone is the top 64 px of the layout viewport, on its right-hand 40%, when the page draws under the top inset (safe areas on). No interactive control may sit there. A JS test checks the header layout rules: the controls are centred, and none lies in that zone, at 382 × 562, 669 × 951, 786 × 669 and 1440 × 900.
4. **Nothing else changes.** Tap targets stay at least 44 px, the keyboard order and focus are unchanged, the document height does not change, and no page jumps. Run Log keeps its own page.

Tests: RED first, then the full JS and Python suites. Lead check: the Duo simulator with the app's safe-area setting on (inner portrait, outer, landscape), then a Claude review agent. Report to `.tmp/lane-sa/report-sa1.md`.

5. **Run Log page (owner, 2026-12-08: "yes").** /view/runlog's "Pipeline" link moves out of the top-right corner zone in the same way, centred in its strip. The same corner-zone test applies at the four sizes.
