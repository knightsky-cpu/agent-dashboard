# P4 lane P · pass LP4: phone layout fixes (owner request, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base `47730ae` (LP3, rebased). `AGENTS.md` and `docs/briefs/p4-lane-p.md` apply. Files you may change: `skill/assets/ops/machines.css`, `skill/assets/ops/pipeline.css`, `skill/assets/ops/chrome.css`, `skill/assets/ops/js/accounts-panel.js`, `skill/assets/ops/js/pipeline.js` (only if item 2 needs it), the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md` to keep it true.

The owner checked `/ops` on the iPhone Duo. Folded, the outer screen gives the page about 382 px of width; unfolded, about 669 px.

1. **Machine cards never scroll sideways.**
   - At 520 px wide and below (the folded phone), the cards stack one per row at full width: remove the horizontal scroller (`overflow-x:auto`, scroll snap) from `.mcol.mstack` there. Keep each card short: the name line, then the cpu, gpu and mem readings side by side in three columns rather than three rows. An expanded card (`aria-expanded="true"`) may grow as it does today.
   - From 521 px to 1180 px, the cards wrap to fit the width with no horizontal scroll for any number of machines (an auto-fit grid with a sensible minimum card width), instead of fixed 3 and 5 column counts. With the usual five machines at about 669 px they still sit in one row, as now.
2. **No empty gap under Agent Activity on phones.** At 1180 px and below, the Agent Activity section reserves about 600 px of height while its content needs about 170 px. Size it to its content at those widths; the desktop layout is unchanged.
3. **Accounts panel text.** The owner approved the account readings, so the disabled-feed text must no longer say they await approval. Change it to "Account readings are off on this server".

Testing: these are layout changes, so the lead does the visual check at 382×562, 669×786, 390×844, 1440×900 and 2560×1440 (exception granted for the visual part). Still add or update source tests where the existing ops tests already pin CSS or text: that no rule at 520 px and below sets horizontal overflow on `.mcol.mstack`, and the new accounts text. Keep the no-inline-style and nonce rules intact.

Report to `.tmp/lane-p/report-lp4.md`. Verification as in `docs/briefs/p4-lane-p.md`.
