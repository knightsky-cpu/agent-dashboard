# Pipeline views and card behaviour (lanes PW-P and PW-C)

Owner decisions, 2026-12-07, after the Pipeline workshop:
- The Pipeline page becomes one fixed-size drawn region with three views: **Board** (the default), **Systems** and **Circuit**. Buttons in the Pipeline header, beside the existing Run Log button, switch between them.
- The views replace the stage cards and the Agent Activity bus. The Run Log keeps its own page.
- Cards open at the top centre of the screen.
- A card opens only on a real tap, never at the end of a scroll.
- Branch and worktree data is collected so the views can show which agent is on which branch, and which worktrees have no agent.

The plan has four passes:
- PW1, card behaviour: page-only.
- PW2, worktree collection: security and server code.
- PW3, Board: written after PW1 and PW2 land.
- PW4, Systems and Circuit: also written after PW1 and PW2 land.

The prototype lives in the lead's private workshop. Its pictures guide the layout; it is not code to copy.

## Pass PW1 · cards open on a real tap, at the top centre (lane PW-P; page bar)

Branch `p4/card-taps`, base main as the lead names it. Files:
- `skill/assets/ops/js/tap.js` (new: one shared tap guard);
- the card openers in `machines.js`, `pipeline.js`, `panels.js`, `ring-view.js`, `holo-view.js` and `dock.js`;
- `inspector.js`, `main.js` (wiring only), `chrome.css`, `holo.css`;
- their tests under `tests/js/`.

No server change.

1. **A shared tap guard (blocking).** A card opens only when all of these hold:
   - it is a primary-pointer press that starts and ends on the same card target;
   - it moves less than 10 CSS px;
   - it lasts under 700 ms;
   - no scroll happened during the press, of the page or of any scroll container around the target;
   - it does not come within 300 ms after a scroll ended. A tap that stops a momentum scroll is not a card tap.
   
   Keyboard activation (Enter or Space, or a click with `detail === 0`) still opens cards. Use it for every card opener:
   - Machines agent cards;
   - Pipeline cards;
   - Run Log rows;
   - Ring nodes and side chips;
   - Holo chips and plot taps (the canvas already uses pointer events; add the scroll rules);
   - the dock, where it opens a card.
   
   Buttons and links that do not open a card are unchanged.
2. **Cards open at the top centre on phones (blocking).** Below 900 CSS px wide, the shared inspector and the Holo card open fixed in the visible screen, horizontally centred, with the top just below the page header and the safe area. Their height ends above the tab bar and the bottom safe area, with their own scroll. Opening a card never needs a page scroll. At 900 px and wider, the inspector keeps today's side panel.
3. HP1b's outside-tap dismissal and close button stay as they are.

Tests: RED first.
- Simulate a scroll gesture in the test DOM (pointer down, move, scroll events, up), a momentum stop (a scroll that ends just before a tap), and a real tap. Assert each opener ignores the first two and opens on the third.
- Assert placement with computed geometry at 382 × 562, 669 × 951 and 786 × 669, and at 1440 × 900 for the side panel.

Lead visual check in the Duo simulator before review. Report to `.tmp/lane-pw-p/report-pw1.md`.

## Pass PW2 · branch and worktree collection (lane PW-C; full security bar)

Branch `p4/pipeline-git`, base main as the lead names it. Files:
- `skill/scripts/probe.py`, `skill/scripts/collector.py`, `skill/scripts/hub_store.py`;
- the snapshot assembly in `skill/scripts/live.py` (no route, port, bind or check change);
- `docs/p1-design.md` §4 and §7;
- their tests.

Read first: `probe.py` (`cwd_names`, `processes`), `collector.py` (`DATA_KEYS`, `_clean_data`, `sample_once`), `hub_store.py` (`latest_sample`, `snapshot`), and `docs/p1-design.md` §2 to §7, including the "Never copied" list.

1. **Find each agent's worktree, by reading files only (blocking).**
   - **Starting point:** the folder the probe already resolves for each agent group (`cwd_names`).
   - **Root:** walk up at most 12 levels to the first directory holding `.git`, which may be a directory or a file.
   - **Linked worktrees:** for a `.git` file, read `gitdir: <path>`; then read `commondir` in that gitdir to find the shared git directory.
   - **Branch:** read `HEAD`. `ref: refs/heads/<name>` gives the branch; a 40-hex value is a detached head, kept as its first 7 characters.
   - **All worktrees of the repo:** list `<common git dir>/worktrees/*/gitdir` and read each one's `HEAD`. Mark a worktree whose folder no longer exists as missing.
   - **Never execute `git`** or any other program for this. Never read `config`, objects, the index, refs other than `HEAD`, logs, or any file outside the repo's git directories.
   - **Limits:** every file read is at most 4 KiB; at most 40 repos and 200 worktrees per machine; symlink loops and unreadable paths are skipped.
   - **Linux and macOS** both work.
2. **Standalone clones (blocking).** Lane and review clones are separate clones, not worktrees.
   - An optional roots file, `<collector home>/worktree-roots` (one absolute path per line, at most 8 roots, owned by the user with mode 0600), names folders whose direct subfolders holding `.git` are listed as clones.
   - With no file, nothing extra is scanned.
   - Tests use temporary homes only.
3. **New collector kind `git.worktrees` (blocking).**
   - **Sending:** from the `sampler` adapter, every 60 s and whenever the set changes.
   - **Data:** `{"repos": [{"repo": <repo folder name>, "worktrees": [{"id": <first 12 hex of sha1 of the full worktree path>, "name": <worktree folder name>, "kind": "main"|"linked"|"clone", "branch": str|null, "detached": <7 hex>|null, "missing": bool, "head_mtime": number|null}]}]}`.
   - **Names:** folder names only, never a path. Names must contain no `/` and are at most 64 characters; branches are at most 120 characters, from `[A-Za-z0-9._/-]`. Anything else is dropped, not repaired.
   - **Agent link:** each `host.sample` procs group gains `"wt": <id>|null`.
   - **Contract:** add the kind and the `wt` key to p1-design §4, with this carve-out. Worktree and branch data appears only in this kind and in `wt`. It carries folder names and branch names, never a full path, cwd, remote URL or config value.
   - **Not collected:** uncommitted changes (that needs git's index), until the owner decides otherwise.
4. **Hub and snapshot (blocking).**
   - The hub keeps the latest `git.worktrees` per host, the same way as `latest_sample`.
   - It re-validates every field against the rules above, refusing rather than repairing.
   - `/snapshot` carries it per host as `worktrees`.
   - No new route. The Host and `?k=` checks are unchanged.
5. **Privacy (blocking).**
   - Fixtures use invented repos and branches under temporary folders: `lab/`, `lane-x`, `p4/demo`.
   - Hostile tests: emails or paths in branch names, `..`, NUL and control characters, very long names, symlinked `.git`, a `gitdir` pointing outside, a huge `HEAD`, a FIFO, and a `.git` folder with no permission.
   - Each one is refused or skipped, with no exception and no leak.

Tests: RED first for every control; mutants under the full bar (AGENTS.md section 9). Patch `subprocess` so any call during worktree discovery fails the test. Python 3.9 syntax, run on 3.9 and current Python. Report to `.tmp/lane-pw-c/report-pw2.md`.

## Pass PW3 and PW4 (written after PW1 and PW2 merge)

- **PW3 · Board:** the default view. A fixed canvas replaces the stage cards and the bus. The header gets Board, Systems and Circuit beside Run Log. It has the needs-you rail, machines × stages, branch bays and the dry dock.
- **PW4 · Systems and Circuit:** the other two views, on the same data.

### PW1 stop 1 resolution (lead, 2026-12-07)

Registering `tap.js` is part of PW1. You may also change `skill/assets/ops/index.html`: add `tap` to the `data-modules` list, and change nothing else in that file. Change `tests/test_ops_routes.py` only if its module-list test needs the new name. Then finish verification as the brief says: full Node and Python suites, scratch mutants, and the report.

### Pass PW1b · the Pipeline pop-up card stays on screen (lead visual check, 2026-12-07)

Base PW1 as committed. In the Lab Ops app on the Duo, inner portrait at 669 × 951, a Pipeline agent card (`.insp.pl-pop-card`, inside `.pl-popover`) opens shifted left, with half of it off the screen.

The cause: PW1's phone rule in `chrome.css` targets every `.insp`. It gives the card `left: calc(... / 2)` and `transform: translateX(-50%)`. But `.pl-pop-card` is `position: relative` inside the `.pl-popover` grid, which already centres it, so the two shifts add up.

Required:
- Keep `.pl-pop-card` centred by its popover only, at the top, below the header. Exclude it from the fixed top-centre rule, or make the rule apply only to the fixed side inspector.
- Make sure no other card is caught by the same rule: the Holo card, the Ring/shared inspector on Graph, Machines cards and Run Log row cards.

Tests: RED first. Add a geometry test asserting that every card overlay's box lies inside the visible viewport at 382 × 562, 669 × 951 and 786 × 669, including `.pl-pop-card` in its popover. Report to `.tmp/lane-pw-p/report-pw1b.md`.

## Pass PW2b · review 100's findings and a full condition sweep (lane PW-C; full bar)

Base PW2 as committed. Review 100 (`.tmp/lane-pw-c/evidence/agy-100.md`) found the privacy and safety core clean: no path, URL, config or repository content escaped, no program was executed, and symlinks, FIFOs, devices, huge files and unreadable folders were all refused. It failed on one bug and on surviving mutants of named controls.

1. **F16, production fix (RED first, six questions).** A missing, unreadable or symlinked root on any line of `worktree-roots` must skip that root only; the remaining roots are still scanned.
2. **F17, production fix.** The roots pre-filter must not follow symlinks. Use the same no-follow checks as `_wt_dir`.
3. **F19, production fix.** Treat a relative `worktrees/<entry>/gitdir` the same way in metadata and in enumeration: resolve it against the admin folder, or refuse it in both places. Normalise a leading `//` so that one path always hashes to one id.
4. **Tests for every blocking survivor F01 to F15.** These are the backlink and confinement checks when discovering from the main repo; the `worktrees` layout check; the `.git` basename on enumerated `gitdir`; `.git` must be a directory for clones under roots; `"."` refused at the collector and the hub; empty branch refused at all three layers; lowercase-only hex for `id`, `detached` and `wt`; non-list `repos` and `worktrees` refused, not repaired; `wt: null` and `head_mtime: null` accepted; a file that grows past 4 KiB during the read is refused; a 41-hex detached head is refused; duplicate ids are not emitted; empty names and invalid admin entry names are refused. Also the F18 boundary survivors: exact-maximum valid inputs (4096 B, a 64-character name, a 120-character branch, 8 roots, 40 repos, 200 worktrees) must be accepted, and one more must be refused.
5. **The sweep, so the next review finds nothing new.** For every condition PW2 added or changed in `probe.py`, `collector.py` and `hub_store.py`, apply these mutants: flip each boundary, negate each comparison, drop each `and`/`or` operand and each regex quantifier bound, and replace each early return or raise with fall-through. Every non-equivalent survivor gets a killing test. In the report, list every mutant as killed, killed by a new test, or equivalent, with a one-line reason; review 100's equivalence notes may be reused.

Python 3.9 syntax; memory rule and test commands as in PW2. Report to `.tmp/lane-pw-c/report-pw2b.md`.

## Pass PW3 · the Board view (lane PW-B; page bar; stacked on PW2)

Branch `p4/pipeline-board`, stacked on `p4/pipeline-git` (PW2), so the `git.worktrees` and `wt` contract and the hub's `/snapshot` `worktrees` field are in the tree. It merges after PW2. No server, route or collector change.

Files:
- `skill/assets/ops/js/board.js` (new);
- `pipeline.js` (the `/view/pipeline` mount only), `views.js`, `main.js` (wiring), `store.js` and `derive.js` (worktrees from the snapshot and the `wt` links);
- `inspector.js` (a worktree card), `tap.js` (reuse it, do not change it), `pipeline.css`;
- `index.html` (add `board` to `data-modules` only);
- `tests/js/` and `tests/fixtures/p4/` (extend `snapshot-basic.json` with an invented `worktrees` inventory and `wt` links, so the lead's dev server shows them).

Visual reference (private, sample data, not code to copy): `.tmp/lane-pw-b/reference/c-board.js` with `shared/`. Take its look from there: layout, glyphs, animation and the needs-you rail.

1. **`/view/pipeline` becomes one fixed-size drawn region (blocking).**
   - Below the strip header, one canvas fills the rest of the viewport down to the tab bar and safe area. The page does not scroll. Nothing outside the canvas changes size when data changes; this is what fixes the jump.
   - The stage cards, the per-role event traces and the Agent Activity bus are no longer rendered on `/view/pipeline`.
   - `/ops` is unchanged in this pass.
2. **The Board (blocking).** Everything the prototype shows, from live data:
   - **NEEDS YOU rail:** approval waits (the existing waiting state and `approval.wait` hook events) as pulsing amber tiles with agent, machine and wait time. Recent tool failures (`tool.end` with `ok` false) appear as red tiles that fade over 20 s. When the rail is empty it shows a calm "all clear" sweep.
   - **Machines × stages matrix:** one row per machine; columns Plan, Build, Review and Merge, from the agent's role. The person role is a YOU pod on its machine row.
   - **Pods:** a short tag of 3 to 6 characters for each agent.
     - Busy pods are filled in the machine colour and flicker on each tool event, with a tool letter.
     - Waiting pods breathe amber.
     - Idle pods are dim outlines.
     - Off agents fold into a "+N off" count per row.
     - A stale machine row is dimmed and marked stale.
   - **Branch bays:** under each row, one chip per worktree from `worktrees` (short branch name, or "@" plus the 7-hex detached id, or the folder name). A line links each pod to its bay through `wt`. Orphans (kind not `main`, with no agent linked) sit in a hatched "dry dock" with their age from `head_mtime`; a `missing` worktree is marked.
   - **No branch data** (old collectors, or no inventory yet): bays show "branch data not available"; pods still render.
   - **Layouts:** text is at least 11px, nothing overlaps, and overflow becomes "+N" at 382 × 562, 669 × 951, 786 × 669 and 1440 × 900. The outer screen uses the compact layout (stage counts and mini pods), as in the reference.
   - **Reduce motion:** a still, correct frame.
3. **Header (blocking).** The strip header gets a view switch, Board, Systems and Circuit, beside the existing Run Log button, built with `withKey` as Run Log is. In PW3 only Board is shown, as active; Systems and Circuit are added in PW4. The choice is held in `#board`, `#systems` or `#circuit` on the URL.
4. **Cards (blocking).**
   - Tapping a pod or a needs-you tile opens the existing agent card through the shared inspector: top-centre on phones, by PW1.
   - Tapping a bay or a dry-dock chip opens a worktree card: repo, folder name, branch or detached id, missing, linked agents, age.
   - Taps use `tap.js`, so scrolling never opens a card. Outside-tap dismissal works as today.
5. **Keyboard and screen reader (blocking).** The canvas is not the only path. A visually hidden but focusable list mirrors every pod, tile and bay, in order. Enter opens the same card. The canvas region has an accessible name and a live summary of counts.
6. **No content (D8).** Only names, kinds, status, tool names and counts. Every string is escaped or set as text.

Tests: RED first.
- Behaviour: the fixed region (the document height is constant across feed updates, so no jump); pods by stage, status and machine; needs-you tiles and the fade of failures; bays and `wt` links; dry dock and missing; no-data state; the "+N" overflow; the keyboard list; card opening through the tap guard.
- Geometry at the four sizes.

Lead visual check in the Duo simulator before review. Page bar. Report to `.tmp/lane-pw-b/report-pw3.md`.

### Pass PW3b · unknown links are not orphans (lead simulator check, 2026-12-07)

Base PW3 as committed. The lead checked the app on the Duo at 669 × 951 with the dev fixtures.

1. **Unknown links (blocking).** When a machine's latest sample has no `wt` key at all (an older collector, or the live fixture events), its agent-to-worktree links are unknown. Do not put that machine's worktrees in the dry dock, and do not mark them orphaned. Show the bays neutral, with "links not reported" on the row. Only a sample that carries `wt` (a value or null) makes a worktree with no linked agent an orphan.
2. **Fixtures.** Give the `host.sample` events in `tests/fixtures/p4/events-basic.jsonl` invented `wt` links matching the snapshot inventory ids, so the dev server shows links and real orphans. Keep one machine with no `wt` key, to show item 1.
3. **The needs-you tile wait time.** With no known wait start, show "waiting", never "?".

Tests: RED first for items 1 and 3; the fixture change is covered by an existing-or-new loader test. Report to `.tmp/lane-pw-b/report-pw3b.md`.

### Pass PW3c · review 104's test gaps (lane PW-B; page bar; tests only)

Base: PW3b, rebased on main after PW2 and PW2b merged. Review 104 found the Board's behaviour correct, but five things a user would notice can break without any test failing. This pass changes tests only: `tests/js/` and, if needed, `tests/fixtures/p4/`. No file under `skill/` changes. If a test cannot be written without a production change, stop and report.

1. **F01 · the worktree card fields.** Give the folder, the branch and the linked agent distinct names in the test state, and assert each row's value: Repo, Folder, Branch or Detached, Missing, Linked agents and Age. Kind as well (F07). Deleting any row, or showing "none" for linked agents, must fail.
2. **F02 · pod-to-bay link lines.** Assert that a line is drawn from each linked pod to its bay, for example by recording `bezierCurveTo` or the stroke calls on the fake context. Drawing no links must fail.
3. **F03 · a missing worktree is marked.** Assert the "!" marker and the failure colour on a missing bay.
4. **F04 · the dry dock.** Assert the hatching and the age label on an orphan in the dry dock. Removing either must fail.
5. **F05 · compact stage counts.** At 382 × 562, assert that the stage counts are drawn. Removing them must fail.
6. **Minors, if cheap:** stale-row dimming (F06) and orphans ordered after the other bays (F08).

Re-apply review 104's mutants M13h, M13d, the Folder deletion, M20, M18b, M21, M22, M25, M19, M19b and M24 on scratch copies, and list each as killed in the report. Report to `.tmp/lane-pw-b/report-pw3c.md`.

## Pass PW4 · Systems and Circuit (lane PW-V; page bar; base main)

Owner, 2026-12-08: build the other two Pipeline views now, with Claude builders and reviews on the Bravo and Charlie. Board (PW3) is live; this pass adds **Systems** and **Circuit** on the same data, in the same fixed drawn region. No server, route, collector or Python change.

Branch `p4/pipeline-views`, base main as the lead names it. Files:
- `skill/assets/ops/js/systems.js` and `skill/assets/ops/js/circuit.js` (new);
- `pipeline.js` (the `/view/pipeline` mount and the view switch only), `header.js` or wherever PW3's view switch lives, `board.js` only to share helpers it already has (do not change the Board's behaviour), `views.js`, `main.js` (wiring), `derive.js` (only if a shared derivation is missing), `inspector.js` (reuse the agent and worktree cards; change only if a view needs a field they lack), `tap.js` (reuse, do not change), `pipeline.css`;
- `skill/assets/ops/index.html` (add `systems` and `circuit` to `data-modules` only);
- `tests/js/` and `tests/fixtures/p4/` (only if the fixtures lack something a view needs).

Visual reference (private, sample data, not code to copy): `.tmp/lane-pw-v/reference/b-systems.js`, `d-circuit.js` and `shared/`. Take their look from there: layout, glyphs, animation and label rules.

1. **View switch (blocking).** The header's view switch from PW3 now shows **Board**, **Systems** and **Circuit**, beside Run Log, built with `withKey` as before. The choice is held in `#board`, `#systems` or `#circuit` on the URL and survives a reload; Board stays the default. Switching views does not change the size of anything outside the drawn region (no jump).
2. **Systems (blocking).** Machine-first, from live data, as the reference shows:
   - each machine is a star (its colour; dimmed and marked stale when stale), with its counts (busy, waiting, idle, off);
   - each worktree is a planet on an orbit around its machine: the main checkout innermost, lanes, then review clones, then temporary ones outermost; a short branch label (or "@" plus the 7-hex detached id, or the folder name); a `missing` worktree is marked;
   - each agent is a moon of the worktree it is linked to by `wt`: waiting moons innermost and amber, idle moons dim and drifting slowly, busy moons outermost in the machine colour, with a flare on each tool event and a red flash on a failed tool (`tool.end` with `ok` false);
   - orphan worktrees (kind not `main`, no agent linked, and links known for that machine) are dashed and show their age from `head_mtime`; with links unknown (no `wt` key in the machine's latest sample) show "links not reported", never orphans (as PW3b);
   - agents with no worktree link orbit the star directly;
   - busy systems get more space; labels never overlap planets, and fall back to an ellipsis rather than collide.
3. **Circuit (blocking).** Git-first, from live data, as the reference shows:
   - the MAIN bus runs along the top edge; each machine is a board section with a header (name, counts, loose LEDs for agents on no worktree, a stale stamp);
   - each worktree is a trace forking off the bus with a 45° jog, ending in a chip with the branch silkscreened on it; `missing` and orphan worktrees are marked as on the Board (orphans only when links are known);
   - agents are LEDs on their chip: busy lit in the machine colour with a packet running along the trace on each tool event, waiting amber, idle dim; a failed tool flashes red;
   - the busiest boards get the most room; the layout keeps its arrangement unless another is clearly better, so boards do not reshuffle on every status change.
4. **Both views: layouts and motion (blocking).** Text at least 11 px, nothing overlaps, overflow becomes "+N", at 382 × 562, 669 × 951, 786 × 669 and 1440 × 900; the outer screen uses a compact form. No per-frame allocation in the draw loop; animation pauses when the page is hidden. Reduce motion gives a still, correct frame. No branch data (old collectors): show "branch data not available" and still draw the agents.
5. **Cards (blocking).** Tapping a moon or LED opens the existing agent card; tapping a planet or chip opens the worktree card; both through the shared inspector at the top centre on phones (PW1), using `tap.js`, so a scroll never opens a card. Outside-tap dismissal works as today.
6. **Keyboard and screen reader (blocking).** As the Board: a visually hidden but focusable list mirrors every agent and worktree in each view, in order; Enter opens the same card; the region has an accessible name and a live summary of counts.
7. **No content (D8).** Only names, kinds, status, tool names and counts. Every string is escaped or set as text.

Tests: RED first.
- Behaviour, per view: view switching and the URL; moons or LEDs by status, machine and `wt` link; orbit or trace order by kind; orphans only with known links; missing marks; failure flashes and their fade; the no-data state; "+N" overflow; the keyboard list; cards through the tap guard; the document height constant across feed updates and view switches.
- Geometry at the four sizes.

Lead visual check in the Duo simulator before review. Page bar. Report to `.tmp/lane-pw-v/report-pw4.md`.

## Pass PW4b · Systems and Circuit as the workshop drew them (lane PW-V; page bar; base main)

Owner, 2026-12-08: "systems and circuit do not look like the workshops i agreed to". The owner approved this rebuild ("Yes, rebuild PW4b").

The lead compared the owner's screenshots of the live views on the Duo's inner screen with the references at the same size. Two causes:
- **The build drifted from the references.**
- **Real data is shaped unlike the sample.** One machine reports about 40 worktrees, nearly all with no agent, and most agents carry no `wt` link because they run in folders the collectors are not told about.

This pass makes both views look like `.tmp/lane-pw-v/reference/b-systems.js` and `d-circuit.js` (with `shared/`) on real-shaped data. No server, route, collector or Python change. The files are PW4's list, plus `tests/fixtures/p4/` and `tests/tools/ops_dev_server.py` (fixture selection only, if it needs it).

1. **A real-shaped fixture (blocking, first).** Add `tests/fixtures/p4/live-crowded.json` (invented names only), loadable with `ops_dev_server.py --live`:
   - five machines;
   - one machine with 40 worktrees: `main` with one busy agent, two lanes with agents, and 37 with none, of mixed ages;
   - two machines whose 6–10 agents mostly carry no `wt` key in an otherwise link-reporting sample;
   - one machine with links not reported;
   - one stale machine;
   - a waiting agent, and a failed tool event.

   The views must render from it through the dev server. Name the exact URL in the report.
2. **Circuit: layout (blocking).** Boards fill the region in a grid, as the reference shows:
   - two columns at 669 × 951 and 786 × 669, one column at 382 × 562, and up to four at 1440 × 900;
   - each board's height follows its content;
   - the busiest boards go first, and the order holds steady between updates.

   The MAIN bus runs along the top, with the operator card at the top right. Branch labels sit on the trace at the left (`main`, the branch, or `@` plus 7 hex characters), never inside the chip.
3. **Circuit: chips (blocking), as the reference shows:**
   - the chip's first line names the repository and the folder's tail;
   - then one row per linked agent: an LED in its status colour, the role letter, the agent name (with an ellipsis if long), and at the right its current tool, or "waiting" in amber, or "idle" dimmed;
   - the chip grows with its rows; past the room available, the last row reads "+N agents".

   Each board header reads as the reference: the name, then "N busy · N wait · N idle · N off", and a stale stamp where it applies.
4. **Circuit: loose agents and idle worktrees (blocking).**
   - Agents with no worktree link sit as rows on one "no worktree" chip on their board, with the same row format. They are never letters in the header.
   - Worktrees with no agent: at most three dashed rows, the newest first ("branch · no agent · age"), then a single "+N idle worktrees" row.
   - With links not reported, the board says "links not reported" and shows no orphans (as PW3b).
5. **Systems: orbits and planets (blocking), as the reference shows:**
   - each planet's orbit is a thin visible ellipse around its star;
   - planets are drawn for `main`, for every worktree with a linked agent, and for at most three worktrees with no agent (the newest, dashed, with their age); the rest become one "+N idle worktrees" label in the system;
   - never a cloud of circles, and no hatched fill;
   - labels sit beside their planets without overlapping, as in the reference.
6. **Systems: moons (blocking).**
   - Agents linked to a worktree orbit its planet.
   - Agents with no link orbit the star on visible rings, the same size as the reference's moons. They are never specks on the star's disc.
   - A full ring ends in "+N" (review 159 M1: `moonsMore` must be drawn).
   - Each system's header shows its counts as in the reference, and the busiest systems get more room.
7. **Review 159 minors (blocking here):**
   - M1 (above);
   - M2: a Circuit row's "no agent" text and its dashes follow each worktree's own `orphan` flag;
   - M3: `failAt` is clamped like the Board's.
8. **Kept from PW4:** the view switch, URL and reload behaviour, cards and the tap guard, the keyboard mirror (every agent and every worktree, including those grouped into "+N"), the motion rules, no content (D8), and a document height that never changes. Board behaviour is unchanged.

Tests: RED first. On both the PW4 fixture and `live-crowded.json`, at the four sizes:
- grid columns, and chip rows by status;
- the loose chip;
- the idle-worktree grouping and its "+N";
- orbit ellipses present, and planet selection;
- loose moons on the star's rings;
- no overlaps, and text at least 11 px;
- the keyboard mirror complete.

Lead check before review: each view next to its reference at the four sizes, on both fixtures, through the dev server. Page bar. Report to `.tmp/lane-pw-v/report-pw4b.md`.
