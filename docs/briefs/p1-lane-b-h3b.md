# P1 lane B · pass H3b: review fixes for H3

For: the Codex builder of lane B. Branch `p1/h3-routes`, worktree `.worktrees/lane-b`, base `82893b2` (H3 as committed). AGENTS.md and `docs/briefs/p1-lane-b.md` apply. Files you may change: `skill/scripts/hub_pull.py`, `skill/scripts/live.py` (only the H3 hub code: route parameter parsing and hub startup), `tests/test_hub_*.py`.

The independent review of H3 found one blocker and two minor problems. For each: the six questions (AGENTS.md §3), one regression test seen failing for that behaviour's reason, then the fix.

1. **Blocker: `ssh_runner` on macOS.** `os.killpg` raises `PermissionError` (not `ProcessLookupError`) when the group's only member has exited but is not yet reaped. Today that replaces the capped result (and on the timeout path the `TimeoutError`), and the child and its pipe are never reaped or closed. Fix: in every `killpg` call treat `PermissionError` like `ProcessLookupError`, and make cleanup always reap the child and close its pipe, whatever is raised. Regression test: a synthetic `sys.executable` child that writes past the cap and exits before the capped read (and the same at the timeout deadline): the result is `(rc, data, True)` (or `TimeoutError`), the child is reaped and the pipe closed. The test must also pass on Linux.
2. **Kill before reap.** Send the process-group kill only while the group can still be ours: kill before `wait()` reaps the leader, never after, so a reused pgid can never be signalled.
3. **Strict integers in the routes (design §7: "a non-integer since, limit or Last-Event-ID returns 400").** Accept only `re.fullmatch(r"-?[0-9]{1,19}")` (ASCII digits, no spaces, `_` or `+`); everything else is 400. Tests: `" 1 "`, `"1_0"`, `"+5"`, a non-ASCII digit, an over-long number.
4. **Hub import failure.** `live.py` must still start, with `STATE["hub"] = None` and the probe path, if importing the hub modules (or `sqlite3`) fails: move those imports inside the guarded startup. Test with a patched import failure.

Verification as in `docs/briefs/p1-lane-b.md`. Report to `.tmp/lane-b/report-h3b.md`.
