# P1 lane A · pass C1b: review fixes for C1

For: the Codex builder of lane A. Branch `p1/c1-spool-and-read`, worktree `.worktrees/lane-a`, base `f10d60a` (C1 as committed). AGENTS.md and `docs/briefs/p1-lane-a.md` still apply in full; this brief adds to them. Design references are to `docs/p1-design.md`.

The independent review of C1 found one contract drift and several hardening gaps. Fix each item below and nothing else. Every item is a fix, so for each one:
- answer the six questions (AGENTS.md §3), one line each;
- write **one** regression test for that one behaviour, run it, and read it failing **for that behaviour's reason** (not a missing API); then make it pass. The C1 review noted that C1's RED runs were batch-level "missing API" failures. This pass must show one behaviour at a time.

Files you may change: `skill/scripts/collector.py`, `tests/test_collector_spool.py`, `tests/test_collector_read.py`, `tests/test_collector_syntax.py`. You may add `tests/test_collector_*.py` files. Nothing else.

## Fixes

1. **Header `last_seq` (contract drift, design §6).** `read_command` takes `last` only from the newest segment. §6 says `last_seq` is "the host_seq of the newest complete line, or `state.host_seq` when the spool is empty". When the newest segment is empty or holds only a partial line and older segments hold complete lines, use the newest complete line from the older segments. A "complete line" is a line `read` itself would output (same validity and epoch rules), ignoring `since` and `max`. Use `state.host_seq` only when no segment holds such a line. Test: complete lines in an older segment, plus an empty newest segment, and the same with a newest segment holding only a partial line.
2. **`boot_id` length at the writer (design §3: str, ≤ 64 chars).** One shared predicate decides whether a boot id is valid, and both the writer and the reader use it. `Spool.__init__` raises `ValueError` for an invalid `boot_id_value`, the same way it rejects an invalid host_id. `boot_id()` returns `""` for any value read that fails the predicate.
3. **`boot_id()` returns `""` when nothing can be read.** Any `Exception` raised by the injected `read_file` or `run_cmd`, or while decoding their output, gives `""` (for example `subprocess.CalledProcessError`, `subprocess.TimeoutExpired`, `UnicodeDecodeError`). Do not catch `BaseException`.
4. **State that parses but is malformed is unreadable (design §5).** `state.json` must be a dict with the fields and types that design §5 and `read_command` expect. Use one shared validator for both. Any other shape raises `RuntimeError("state unreadable")`, leaves every file untouched and releases the lock, exactly as a parse failure does today. Tests: `{}`, `[]`, `host_seq` as a string.
5. **`read` output is UTF-8 whatever the locale.** `main` must write the reply as UTF-8 bytes to the underlying binary stdout, never through a locale-encoded text stream. Keep `read_command(text, home, out, err, now)` and its existing tests. Test: an event whose data holds a non-Latin-1 character, read through `main` with a stdout whose text encoding is Latin-1, produces valid UTF-8 and exits 0.
6. **No tracebacks or paths to the SSH peer.** After the request has parsed, any unexpected `Exception` in the read path writes one fixed line to `err` (no exception text, no path) and returns exit 1, unless design §6 already specifies the outcome. `_events` skips a line whose parsing raises `RecursionError`, like any other unparseable line. Tests: a spool path that is a regular file, and a deeply nested line.
7. **Non-finite numbers in a spool line.** A line whose parsed values contain a non-finite number (for example `1e400`) is skipped like an unparseable line. `read` must not raise.
8. **`ftruncate` failure during rollback.** If the rollback truncate itself fails, mark the `Spool` damaged: every later `emit` raises `RuntimeError("spool damaged")` without writing, until the spool is closed and reopened, when the existing torn-tail repair runs. Test: a write that fails part-way and a truncate that also fails, then another emit.
9. **Pruning is best effort.** Pruning runs after a successful append, so an `OSError` while deleting an old segment must not make `emit` raise. Skip that segment and try again on a later emit.
10. **Config limits (design §5).** `max_segments` and `max_segment_bytes`, when present in `config.json`, must be `int` (not `bool`) and ≥ 1. Otherwise `Spool.__init__` raises `ValueError`, as it does for a bad host_id.
11. **`adapter.unsupported` reasons (design §4).** `emit` refuses an `adapter.unsupported` event whose `reason` is not one of the three fixed reasons, the same way it refuses other allow-list violations.
12. **Tuples in data (design §3).** Walk tuples like lists when capping strings and checking depth and size, so every string anywhere in `data` is capped.
13. **Syntax guard coverage (design §2).** `tests/test_collector_syntax.py` also walks `tests/test_collector_*.py`, and fails rather than skips if `skill/scripts/collector.py` is missing.

## Verification

As in `docs/briefs/p1-lane-a.md`: both full suites (`python3` and `/usr/bin/python3`), the 3.9 `py_compile` command, and the node suite, with real counts.

## Report

Write the AGENTS.md §6 report to `.tmp/lane-a/report-c1b.md` and repeat it as your final message. In the TDD evidence give, for each numbered fix, the test name and the exact failure you read.
