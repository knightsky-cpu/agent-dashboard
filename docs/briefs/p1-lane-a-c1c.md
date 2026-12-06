# P1 lane A · pass C1c: re-review fixes for C1b

For: the Codex builder of lane A. Branch `p1/c1-spool-and-read`, worktree `.worktrees/lane-a`, base `717ceb5` (C1b as committed). AGENTS.md, `docs/briefs/p1-lane-a.md` and `docs/briefs/p1-lane-a-c1b.md` still apply. The design copy at `.tmp/lane-a/p1-design.md` is current and wins over the one in your worktree. Do not edit `docs/`.

The independent re-review confirmed that all thirteen C1b items are fixed, and found the problems below. Same rules as C1b: six questions per fix, one regression test per item seen failing **for that behaviour's reason** before the fix (on `/usr/bin/python3` where only 3.9 shows the failure, and say so).

Files you may change: `skill/scripts/collector.py` and `tests/test_collector_*.py`.

1. **Pruning stays oldest first and contiguous (design §5).** C1b's `except OSError: continue` deletes newer obsolete segments after an older one fails, leaving a hole the hub cannot see (`first_seq` stays old, so no gap is recorded). On the first failed delete, stop pruning (`break`) and retry on a later emit. Correct `test_09` to expect no hole: after a failure on the oldest obsolete segment, no newer segment is deleted.
2. **Listing after the append is best effort too.** The segment listing used for pruning after a successful append must not make `emit` raise on `OSError`; skip pruning this time.
3. **Tests for the two `RecursionError` catches.** C1b added `RecursionError` to the state-load handler in `Spool.__init__` (gives `RuntimeError("state unreadable")`) and to the metadata handler in the read path (gives "not initialized", exit 3). Both are correct per design §5 and §6 but untested. Add one regression test each, with a deeply nested `state.json`, that fails without the catch on `/usr/bin/python3` 3.9.
4. **The finite-number check never drops a valid line.** `_finite_values` recurses and can hit `RecursionError` on a deep but valid line the writer accepted, so `read` silently drops it. Walk values iteratively (an explicit stack). Test: a `token.usage` line nested a few hundred levels deep inside `rate_limits` is emitted and read back.
5. **A line that cannot be sent is skipped, not fatal.** A complete line whose re-serialized JSON cannot be encoded as UTF-8 (for example an escaped lone surrogate) is skipped like an unparseable line, so one corrupt line can no longer make every later pull fail. Test with a hand-written segment line.

Verification and report as in C1b; report to `.tmp/lane-a/report-c1c.md`.
