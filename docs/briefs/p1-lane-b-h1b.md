# P1 lane B · pass H1b: review fixes for H1

For: the Codex builder of lane B. Branch `p1/h1-store`, worktree `.worktrees/lane-b`, base `47ff5a7` (H1 as committed). AGENTS.md and `docs/briefs/p1-lane-b.md` still apply in full; this brief adds to them. Design references are to `docs/p1-design.md`.

The independent review of H1 found no merge blocker but several real defects. One of them was in the design itself; the lead has corrected the design's cursor rule (item 1), and copies of the corrected design and lane B brief are in `.tmp/lane-b/` next to this brief. Where they differ from the copies in your worktree, the copies in `.tmp/lane-b/` win. Do not edit `docs/`.

Every item is a fix, so for each one:
- answer the six questions (AGENTS.md §3), one line each;
- write **one** regression test for that one behaviour, run it, and read it failing **for that behaviour's reason**; then make it pass.

Files you may change: `skill/scripts/hub_store.py` and `tests/test_hub_store.py`. Nothing else.

## Fixes

1. **A gap is recorded once (corrected design §7 cursor rule).** After a gap event is recorded, the new `last_seq` is at least `header.first_seq - 1`. Test: seqs 1–10 stored, then the same empty reply with `first_seq 61, last_seq 60` ingested three times. Exactly one gap `{11, 60}`, `last_seq` 60, and no re-pull after the first call.
2. **`since` above the header in the same epoch.** Keep the design's behaviour (keep `last_seq = since`, store nothing) and add a test that pins it. The lane B brief's wording was corrected to match: `last_seq` is never below `since` and never above `max(since, header.last_seq)`.
3. **One line's numbers can never abort the batch.** An event whose `ts`, or any other value bound to an SQLite column, is an int outside signed 64-bit is a rejected line (counted in `rejected`), never an exception out of `ingest`. A genuine database failure still rolls back the whole ingest, as today. Test: seqs 1–3 with seq 2's `ts` at `10**20`. Result `(2, 1, False)`, and the next pull is unaffected.
4. **Huge integers are cheap to refuse.** Parse every line with a `parse_int` hook that refuses a digit string longer than 20 characters (the line becomes a rejected line). Never re-serialize the raw, unvalidated event: validate and rebuild first, serialize only the rebuilt body. Test the hook's refusal and that such a line is rejected. Do not write timing assertions.
5. **Header strings must be storable.** A header `boot_id` (or any other header string) that cannot be encoded as UTF-8, for example a lone surrogate, raises `BadHeader` after recording `bad header`, like every other bad header.
6. **The configured `host_id` is checked before anything is written.** `ingest`, `record_error` and `mark_ok` raise `ValueError` for a `host_id` that is not a `str` matching the design's host-id pattern, and write no row. A valid configured `host_id` with a bad header still raises `BadHeader` as today.
7. **Dict keys in data are strings capped like values (design §3).** An event whose `data` holds a dict key longer than 200 characters is a rejected line. Do not truncate keys.
8. **`token.usage` drops empty parts (design §4).** Omit `rate_limits`, `primary` or `secondary` when none of their fields survives the type check.
9. **Coverage only:** a test that a pre-existing `hub.sqlite` with mode 0644 is made 0600 when the store opens (the review confirmed the code already does this). Report it as coverage, not TDD.

Not in this pass: the 900 s rollup weighting stays "weighted by n", as design §7 says.

## Verification

As in `docs/briefs/p1-lane-b.md`, with the corrected compile command: `/usr/bin/python3 -I -B -m py_compile skill/scripts/hub_store.py skill/scripts/live.py skill/scripts/snapshot.py`. Both full suites (`python3` and `/usr/bin/python3`) and the node suite, with real counts.

## Report

Write the AGENTS.md §6 report to `.tmp/lane-b/report-h1b.md` and repeat it as your final message. In the TDD evidence give, for each numbered fix, the test name and the exact failure you read.
