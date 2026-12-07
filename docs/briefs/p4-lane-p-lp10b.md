# P4 lane P · pass LP10b: anchor on what the reader is looking at (lead, 2026-12-06)

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base: `main` at the hash the lead names. The branch already carries LP10 (`da2fa45`); this pass corrects it. `AGENTS.md`, `docs/briefs/p4-lane-p.md` and the LP7 to LP10 briefs apply. Files you may change: `skill/assets/ops/js/main.js`, `skill/assets/ops/js/accounts-panel.js` (only to route its own repaints through the helper in item 3), `skill/assets/ops/chrome.css`, the matching `tests/js/ops-*.test.mjs`, and `docs/p4-design.md`. This is a fix: answer the six questions (AGENTS.md section 3), and give every item a regression test that fails on `da2fa45`.

The evidence is in your worktree: the lead's cross-check `.tmp/lane-p/evidence-lp10/crosscheck-lp10.json` and review `.tmp/lane-p/evidence-lp10/agy-30.md`. The cross-check's harnesses are under `.tmp/xcheck23/`. You may read them and reuse their layout model in your own tests under `tests/js/`, but write your tests yourself.

LP10's idea stays: in `frame()`, measure an anchor before rendering, then scroll by exactly how far it moved. Its choice of anchor is wrong. It picks the container whose top edge is nearest the screen top, by absolute distance. That is often a role column below the one being read. Growth between the reader and that column then goes uncorrected: the owner's Run Log symptom remains at 382×562, 704×786 and 1440×900 (X23-1 a–c). Or the growth is over-corrected, and cards the reader is looking at scroll off screen (X23-1 d, a regression from LP10).

1. **The anchor is what the reader is looking at (blocking; X23-1).** Let the reader line be the bottom of the sticky header, or 0 when there is none.
   - Candidates are the stable containers LP10 uses (regions, `.pl-bus`, `.sg`, `.pn`, the legend) plus keyed items that may be rebuilt by `innerHTML` but carry an identity: `.ag[data-id]`, `.mc[data-m]`, `.dr[data-m]`, `[data-port]` and `[data-ev]`.
   - The anchor is the first candidate in document order whose top is at or below the reader line and which is at least partly visible: the first thing the reader sees. A container that spans the line never loses to a container below it. Descend into it instead: its first keyed or stable descendant whose top is at or below the line wins. Use the spanning container itself only when it has no such descendant on screen.
   - Record the anchor as its key: a selector built with `cssEsc` from its class and data attribute, or the element itself for a stable container. Also record the stable container that holds it, as a fallback. After the render, find the anchor again by key. If it is gone, use the fallback. If both are gone, make no correction.
   - Skip fixed-position elements, as LP10 does.
   - Tests use a block-flow layout model, where inserting h px at a document y grows every box that spans y and shifts every box below it, and the scroll position is clamped to the page height. They cover:
     - X23-1 cases a–d at 382×562 (stacked roles), 704×786 (the 3×2 band grid) and 1440×900 (`/view/pipeline` columns);
     - the straddle cases: a tall `.sg` followed by `.pn-log`, a `.sg` followed by the next `.sg`, and on `/ops` a tall machines region followed by the pipeline region;
     - growth both above and below the reader, in each case.
     Below the reader the reader never moves. Above the reader it moves by exactly the change.

2. **At the bottom, stay at the bottom (blocking; the owner's report).** If the page was scrolled to its end before a data render (`scrollY > 0` and `scrollY + innerHeight >= scrollHeight - 2`), keep it at its end after the render instead of using the anchor. A reader at the Run Log at the bottom of `/view/pipeline` stays on the Run Log at every width, whichever role grows or shrinks, including a visible role that sits between the screen top and the Run Log (X23-1 a). Tests at the three sizes: grow and shrink each of the five roles while the page is at the bottom. The Run Log's top stays where it was, unless the page became too short to scroll, where the browser's own clamp decides.

3. **Repaints outside the frame are corrected too (blocking; X23-3).** Subscribers run inside `dispatch()` before the frame, and the accounts panel's 5-minute poll repaints on its own. Put the measure-then-correct logic in one helper in `main.js`, for example `keepPlace(fn)`. It measures the anchor, runs `fn`, finds the anchor again and corrects once.
   - `frame()` uses it around its renders.
   - `dispatch()` uses it around its subscriber calls.
   - Modules reach it through `ctx`. `accounts-panel.js` wraps its poll-driven `paint()` in it, when present.
   - The same rules apply everywhere: no correction at the top, while scroll-locked (`pageLocked()`), in the expanded dock view, or for a render the user's own action caused (`userRender`). A frame that renders nothing measures nothing.
   - Tests, using `main.js`'s own dispatch and loop: a subscriber that grows `.pn-acct` while the reader is at the `/ops` legend, at 704×786; one change that grows the pipeline in the frame and the accounts panel in the subscriber, where the reader ends exactly where it started; and the poll repaint.

4. **Every view has an anchor that moves (blocking; X23-2, review 30 F1).** `.mc[data-m]` cards are candidates through item 1, so `/view/machines` is corrected when a card above the reader changes height in place. Model the real machines view in its tests: one `#machines` region under the 36 px strip header, nine `.mc` cards in a column. Cover a card going down and shrinking above the reader, and a card growing while the reader is at the bottom. For `/view/graph` and `/view/accounts`, test the real geometry of each view, not a shared two-region fake. Where a view has no keyed item, items 1 and 2 still apply. Say in the report what each view anchors on.

5. **Smaller points (review 30 F2, F3; nit X23-2).**
   - Correct only when `Math.abs(dy) >= 0.5`.
   - Scroll with the two-number form `window.scrollTo(window.scrollX, window.scrollY + dy)`, or with `scrollBy(0, dy)`. Do not use `behavior: 'instant'`, which older WebKit rejects. Keep a test that no stylesheet sets `scroll-behavior: smooth` on the root.
   - Give the `scrollY <= 0` guard a test that fails without it: at the top of the page, a render that grows something above the first region makes no scroll call.
   - Also add review 30's F3 cases: an anchor whose top is above the line inside a tall section, a gap between sections, and a shrink at the bottom clamp.

Keep `:root{overflow-anchor:none}`, and keep LP10's `userRender` rule. Report which mutants your tests kill. At least these must fail tests:
- choosing by absolute distance again;
- removing the bottom rule;
- removing the subscriber wrap;
- removing each guard (top, lock, `userRender`, epsilon);
- dropping `.mc` from the candidates.

Keep everything else unchanged. Report to `.tmp/lane-p/report-lp10b.md`. Verification as in `docs/briefs/p4-lane-p.md`.

The lead re-checks it in a browser with anchoring forced off, at 382×562, 704×786 and 1440×900. The check injects `/live.json` changes into each role while the page sits at the Run Log, while the page sits mid-way with the screen top inside a role column, and on `/view/machines` and `/ops`.
