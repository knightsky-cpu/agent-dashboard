# P1 lane A · pass C3b: review fixes for C3

For: the Codex builder of lane A. Branch `p1/c3-claude-register`, worktree `.worktrees/lane-a`, base `88048f0` (C3 as committed). AGENTS.md and `docs/briefs/p1-lane-a.md` apply. Files you may change: `skill/scripts/collector.py`, `tests/test_collector_claude.py`, `tests/test_collector_run.py`.

The independent review of C3 found one blocker and three minor problems. For each: the six questions (AGENTS.md §3), one regression test seen failing for that behaviour's reason, then the fix.

1. **Blocker: one bad register file must not stop Claude tracking.** Any file that cannot be read or parsed (empty, torn, invalid UTF-8, too deeply nested, an over-long integer, an open that raises `OSError` such as permission or a symlink loop) is handled per file: emit `adapter.unsupported` with reason `"missing or mistyped field"` once per file name, skip that file, and process every other file normally in the same poll. Only an unreadable register *folder* may end the poll, and `run` already contains that. Tests: a valid file plus each kind of bad file in the same folder; the valid one still gets `session.start`/`update`/`end`.
2. **Once-per-name reporting (lead decision).** Keep the reported-names set in memory, as built. After a restart an unchanged bad file may be reported once more; that is accepted and the brief's restart rule is read as covering valid files only. But clear a name from the set when its file becomes valid, so a file that turns bad again is reported again. Test both.
3. **State keeps capped values.** Store and compare the values exactly as emitted (strings capped at 200 characters), so `state.json` never holds an oversized string and a change only past character 200 emits nothing.
4. **`adapter_interval` validated** like `sample_interval` (C4 step 0): int or float, not bool, finite, between 1 and 3600, else `ValueError` before the loop starts.
5. **Coverage only:** restore a check that the `main()` run path still emits a second `host.sample` and a `heartbeat` (raise `max_loops` as needed).

Verification and report as in `docs/briefs/p1-lane-a.md`; report to `.tmp/lane-a/report-c3b.md`.
