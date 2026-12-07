# Python: from 3.9 to current (lead, 2026-12-07)

The owner decided to stop building for Python 3.9: "why build for old python that is not up to date". Every lab machine already has a current Python:
- Homebrew 3.15 at `/opt/homebrew/bin/python3` on the Alpha and the Echo;
- 3.14 on the Delta, the Bravo and the Charlie.

The 3.9 is only Apple's `/usr/bin/python3`, which the Mac collector services and the forced collector-read commands still name. The lead switches those during the approved rollout. Until both Macs are switched, `skill/scripts` must still run on 3.9. After that the 3.9 rule (`docs/p1-design.md` §2, and AGENTS.md section 5's two-interpreter runs) and the per-lane 3.9 syntax-guard tests go, in a cleanup pass.

## Pass Y1 · run on current Python, fix deprecations, plan the cleanup (lane Y, Bravo)

For: the Codex builder of lane Y, on the Bravo, on branch `py/modern`. `AGENTS.md` applies, including "Builders on the Bravo".

1. **Run everything with warnings as errors.** Run the full Python suite under the Bravo's Python 3.14, with `python3 -I -W error -X dev -m unittest discover -s tests -t . -p 'test_*.py' -v`. Also run every `skill/scripts/*.py` import with `-W error`, without starting anything. Record every warning, deprecation, `ResourceWarning` and failure, and which file and line it comes from.
2. **Fix what is yours.** You may change these files and their tests: `live.py`, `snapshot.py`, `probe.py`, `hub_pull.py`, `ops_routes.py`, `build.py`, `chat.py`, `accounts_feed.py` and `agent-dash`. Fix only deprecations, warnings and real failures on 3.14. Each fix gets the six questions and RED first: the test must fail under `-W error` before the fix. Keep 3.9-compatible syntax for now, because the Macs still run 3.9 until the lead switches them.
   - **Do not touch** `collector.py`, `hub_store.py` or `lab_hook.py` (lane K), `docs/`, or anything outside `skill/scripts` and `tests/`. List their findings for lane K instead.
   - Never run the real probe or a server, and never read the owner's data.
3. **Plan the cleanup** in `.tmp/lane-y/cleanup-plan.md`. List every place that exists only because of 3.9:
   - the syntax-guard tests (file, test name, which lane);
   - the two-interpreter rules in AGENTS.md and `docs/p1-design.md` §2;
   - the `collector.start` version field;
   - any 3.9 workaround in the code, such as avoided `match`, avoided `X | Y` annotations, `tomllib` unavailable, or `removeprefix` notes.

   For each, give the exact change for the cleanup pass, and say which lane owns the file.

Report to `.tmp/lane-y/report-y1.md`.
