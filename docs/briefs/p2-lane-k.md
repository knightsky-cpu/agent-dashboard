# P2 lane K · pass K1: the Claude observer hook, the collector adapter and hub acceptance

For: the Codex builder of lane K. Branch `p2/hooks`, worktree `.worktrees/lane-k`, base `main` at the commit the lead names. `AGENTS.md` applies in full. The design is `docs/p2-design.md` (owner decisions D6, D7 and D8 for P2: **metadata only**); the P1 contract it extends is `docs/p1-design.md` (§2 to §7: the collector, envelope, kinds, spool, `read`, hub). If this brief, the designs and AGENTS.md disagree, AGENTS.md wins, then `docs/p2-design.md`: stop and report.

## Files you may change

- new `skill/scripts/lab_hook.py` (the hook program) and new `tests/test_lab_hook.py`;
- `skill/scripts/collector.py` (a new `ClaudeHooks` adapter in the run loop, `DATA_KEYS`, `_clean_data`, the state key and its validation, the `adapter.unsupported` allow-lists) and new `tests/test_collector_hooks.py` (existing collector tests may change only where an allow-list they pin grows);
- `skill/scripts/hub_store.py` (`COLLECTOR_KINDS`, a dedicated `_data` branch for every new kind, the adapter allow-list) and new `tests/test_hub_store_hooks.py`;
- nothing else. Not the page (`skill/assets/…`, `feed.js`, `store.js`), not `live.py`, not `docs/`. The page side is P2b, after another lane's change to `store.js` merges.

## What to build

1. **`lab_hook.py`**, run by Claude Code as `python3 -I <path>/lab_hook.py` for the events in `docs/p2-design.md`'s table:
   - read stdin once, capped (for example 1 MiB; over the cap, drop the event); parse JSON; on any problem, drop the event silently;
   - map `hook_event_name` to the kinds in the design and build the output **only** from the named metadata fields (`session_id`, `agent_id`, `agent_type`, `tool_name`, `tool_use_id`, `duration_ms`, the success flag, `task_id`, `teammate_name`, `trigger`, the error type word, and the message recipient identifier for the messaging tool). Never read `prompt`, `tool_input` (except the single recipient identifier of the messaging tool, pattern-checked), `tool_response`, `error` text, `message`, `last_assistant_message`, `compact_summary`, `custom_instructions`, `task_subject`, `task_description`, `content`, `cwd`, `transcript_path` or any path into the output;
   - identifiers must match a strict pattern (for example `[A-Za-z0-9._:@-]{1,128}`), names and types `[A-Za-z0-9 ._:-]{1,64}`, otherwise that field is dropped; numbers must be finite and in range;
   - add `hook_pid` (`os.getppid()`) and, when present and valid, `lab` from `LAB_AGENT_ID`, `LAB_ROLE`, `LAB_TASK_ID`, `LAB_PARENT_AGENT`;
   - append one line (at most 4096 bytes, else drop) to `$LAB_COLLECTOR_HOME/inbox/claude-<session_id>.jsonl` (default home `~/.lab-collector`; create `inbox/` 0700 if missing; file 0600; `O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW`; a single `write()`; drop if the file is over a size cap); the line holds `v`, `kind`, `ts` and `data`;
   - **always exit 0, print nothing, never raise**, whatever the input (wrap everything); no network; no imports beyond the standard library; fast (measure it in a test: well under 50 ms for one event on this machine).
2. **Collector `ClaudeHooks` adapter**: in the run loop next to the Claude register and Codex rollouts, tail `inbox/claude-*.jsonl` (regular files only, `O_NOFOLLOW`, per-file offsets in `state.json`, complete lines only, a capped line length), validate each line again against the same allow-list and patterns, and emit it with `spool.emit(kind, data, adapter="claude-hook")` and provenance `observed`. Malformed or oversized input becomes `adapter.unsupported` with a fixed reason. Delete a consumed file once it is fully read and unchanged for a while. Existing behaviour unchanged.
3. **Hub acceptance**: `hub_store.py` accepts the new kinds with a dedicated `_data` branch each (required typed fields, the same patterns, everything else dropped), the new adapter name, and the `lab` object as declared identity inside `data`. Unknown fields are dropped; a missing required field rejects the event. Watch the existing trap: the final `else` of `_data` treats unknown kinds as `token.usage`; every new kind needs its own branch.

## Tests (RED first)

- `tests/test_lab_hook.py`: for every Claude hook event in the design, a synthetic input where **every content field holds a unique marker string** (prompt, tool_input, tool_response, error, message, last_assistant_message, compact_summary, task_subject, task_description, cwd, transcript paths); assert the written line contains none of the markers, has exactly the allowed keys, and the right kind. Invalid JSON, huge input, missing fields, wrong types, hostile identifiers (path separators, newlines, very long), a symlinked inbox file, an over-cap file, an unwritable inbox: no output, no exception, exit 0, nothing printed. `LAB_*` values valid and invalid. The 4096-byte line cap. Timing.
- `tests/test_collector_hooks.py`: the adapter emits the right spool events from inbox lines; offsets survive a restart; a partial last line waits; malformed and oversized lines become `adapter.unsupported`; a symlink is refused; consumed files are deleted; content markers smuggled into an inbox line are dropped by the adapter's own allow-list.
- `tests/test_hub_store_hooks.py`: each new kind is accepted with valid data and rejected without its required fields; unknown fields and content are dropped; the `token.usage` trap is closed for these kinds; the adapter name is accepted.
- All existing Python and JS suites pass on `python3` and `/usr/bin/python3` (3.9), and `py_compile` of every script under 3.9.

## Not in this pass

No installation, no change to any `~/.claude` file, no running hook, no deploy. The lead shows the owner the exact install later (P2c).

Report to `.tmp/lane-k/report-k1.md` with the AGENTS.md §6 template, repeated as your final message.


## Pass K1b · fixes from the K1 review (lead, 2026-12-06)
Branch `p2/hooks`, base K1 as committed (the lead names the hash). Same files as K1. Every item is a fix with the six questions and a regression test that fails on K1.
1. **Read the real SendMessage field (blocking; cross-check, verified against Claude Code's tool schema).** Claude Code's `SendMessage` input has `to`, `message`, `summary` and `notify_when_idle` (no `recipient`); `to` can be a plain name (`lane-2`) or a name with a reference (`worker [3fa9c1]`). Take the recipient only from `to`, accept exactly those two shapes (name `[A-Za-z0-9._:-]{1,64}`, optional ` [<4-16 hex>]`), never read `message` or `summary`. If `to` is missing or invalid, still emit `tool.start` without a recipient instead of dropping the whole event.
2. **A short write never corrupts the next event (blocking).** Check the byte count `os.write` returns; on a short or failed write, `ftruncate` the file back to its size before the write. Test with a forced short write (patched `os.write` or `RLIMIT_FSIZE` in a subprocess).
3. **No event lost when a consumed file is removed (blocking).** Replace check-then-unlink: when the adapter has fully read a file, rename it to a private name the hook never opens (for example `.draining-<name>`), drain any bytes that landed before the rename, then delete it. A hook firing at that moment creates a fresh file. Test the race with an injected write between the last read and the removal.
4. **The size cap limits the backlog, not the file's lifetime (blocking).** With item 3, fully consumed files are renamed away promptly instead of after 60 s of quiet, so a busy session never hits the cap while the collector keeps up; the hook's cap then only bounds an unread backlog. Test 7000 hook calls with regular polls: every event arrives.
5. **The hook never changes an inbox the owner set up (minor; agy M1).** Create `inbox/` 0700 only when missing; if it exists with other permissions or is not owned by the user, do not chmod it: drop the event.
6. **Tighter patterns (minor; agy M2).** No `@` in any identifier or name pattern, and reject values shaped like an IPv4 address. Test email-, IP- and URL-shaped values in every field.
7. **Tests (agy B1, B2).** Measure the hook's own time in-process (call `main()` with patched stdin) with a bound that holds on `/usr/bin/python3` 3.9, and keep a separate generous subprocess smoke check; add tests that fail without the three behaviours the review found untested (collector.py around the offset checkpoint and the deletion check, lab_hook.py's inbox creation and size cap).

## Pass K1c · fixes from the K1b review and cross-check (lead, 2026-12-06)
Branch `p2/hooks`, base K1b as committed (the lead names the hash). Same files as K1. Echo review 17 failed K1b, and the lead's cross-check found two more ways to lose events; the lead reproduced B1 and the M-C6 mutation. Evidence is in your worktree at `.tmp/lane-k/evidence-k1b/` (`agy-17.md`, `crosscheck-k1b.json` and the reviewer's proof scripts under `review17/`): read them first. Every item is a fix with the six questions and a regression test that fails on K1b, unless it says tests only. For tests-only items, show in the report the mutant you applied in a scratch copy under `.tmp/lane-k/` and the test that fails on it. The rule that binds all of them: **every event a hook accepts arrives exactly once and intact, or that one event is lost because of a real failure** (`docs/p2-design.md`, "The hook is an observer": "A hook failure loses one event"). Lock contention, a retire rename or a sibling's rollback is not a failure.
1. **Parallel hooks never drop an event (blocking; cross-check K-CONC-1).** When `flock(LOCK_EX|LOCK_NB)` is busy because another hook holds it, retry with short bounded sleeps (writers hold it for microseconds; keep the hook's total added time small and bounded, and state the bound) instead of returning. The review's "drop on contention by design" note is overruled by that rule.
2. **A retire rename never drops an event (blocking; cross-check K-CONC-2).** `os.open(..., O_CREAT, dir_fd=...)` can fail with ENOENT on macOS while the collector renames the same name; treat that like the other ENOENT paths in the retry loop.
3. **The collector never reads uncommitted bytes (blocking; review B1).** `ClaudeHooks.poll` must not read ahead of what is committed: read only while holding the file's lock (so a hook's write and its rollback are one step to the reader), read without a buffer that survives a lock release (for example `os.pread` or a fresh read from the saved offset each time), and consume only complete lines. Test with the reviewer's case: a short write, its rollback, then a valid event at the same offset, read both before and after the retire rename; the valid event arrives intact.
4. **The hook's rollback size is taken under the lock (blocking, tests only; review B3).** A test that fails if the `os.fstat` after `flock` (lab_hook.py around 138) is removed: a sibling hook's committed event must survive another hook's short-write rollback.
5. **The rename, drain and delete steps each have a test that fails without them (blocking, tests only; review B2):** the post-rename drain (M-C4, and assert that the first poll drained and unlinked), the deletion guard `state["offset"] == size` (M-C6: trailing partial bytes are never deleted), `spool.save_state()` before the rename (M-C7: a crash after the rename does not replay emitted events), and the file-name versus `session_id` check (M-C10).
6. **One end-to-end concurrency test (blocking).** Real `python3 -I lab_hook.py` processes, at least 400 events across one and several sessions, 2, 5 and 50 at a time, with a collector polling every few milliseconds and retiring files: every event arrives exactly once, none corrupt, none `adapter.unsupported`. It must fail on K1b. Keep its run time reasonable (state it) and pass on `/usr/bin/python3` 3.9 too.
7. **Address-shaped values are refused at all three layers (minor; review M1, cross-check).** Reject a value when any space-separated part, after removing one trailing `:<digits>` and one trailing `.`, parses as an IPv4 or IPv6 address (`ipaddress`), or is MAC-shaped; reject names that are empty after stripping or have leading or trailing whitespace. One shared rule, the same in `lab_hook.py`, `collector.py` and `hub_store.py`, tested in every field with the review's and the cross-check's examples (`192.0.2.1:8080`, `2001:db8::1`, `::1`, `::ffff:192.0.2.1`, `aa:bb:cc:dd:ee:ff`, `host 192.0.2.1`, `192.0.2.1.`, `"   "`); plain names like `lane-2`, `worker [3fa9c1]` and `alpha` still pass. Use documentation addresses only.
8. **Nits:** N1 keep `quiet_since` for K1 state compatibility but say so in a comment, or remove it with a state migration test; K-CONC-3 (a crash mid-drain loses at most one line) matches P1 §5: no change, but say so in the report.

## Pass K1d · the last lock, address forms and a dead writer's tail (lead, 2026-12-06)
Branch `p2/hooks`, base K1c as committed (the lead names the hash). Same files as K1. Echo review 20 failed K1c on one test gap that the lead reproduced and the cross-check found independently; the production code passed every integrity probe. Evidence: `.tmp/lane-k/evidence-k1c/` (`agy-20.md`, `crosscheck-k1c.json`). Same rules as K1c: six questions for fixes, RED first, mutants only in scratch copies under `.tmp/lane-k/`.
1. **The final lock before the size check and unlink has a deterministic test (blocking; review B1, cross-check).** Removing `fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)` before the final size check (collector.py around 893) must fail a test every time, not by chance: a hook that has locked and checked the canonical name pauses inside its write across the collector's rename (the reviewer's and the cross-check's reproduction); with the lock, both events arrive and the inbox ends empty.
2. **No stale entry in `state.json` between unlink and save (minor; review M1).** Save state after removing the canonical entry and before the unlink, so a crash in that window can never leave an old `(dev, ino, offset)` that a reused inode would match. Test it.
3. **A dead hook's partial line never corrupts the next event (minor; cross-check).** If a hook dies after a short write and before its rollback, the next hook (which holds the lock, so no other writer is mid-line) must not append to that tail: when the file does not end in a newline, start its own line with one. The torn bytes then become one `adapter.unsupported` line and the next event arrives intact. Test with a leftover tail.
4. **Address forms (minor; cross-check PRIV-1, PRIV-2, port-then-dot).** One shared rule, the same in all three layers, refusing a value when: any substring is four dot-separated numeric parts (decimal, `0x` hex or leading-zero octal), even when joined to other text by `:`, `-`, `_`, `.` or `/` (e.g. `host-192.0.2.1`, `192.0.2.1:8080.`, `192.0.2.1..`); any space-, bracket- or slash-separated part, after stripping a port, brackets, a zone (`%…`) and trailing dots in any order, parses as IPv6; or any part is a MAC address in colon, dash, unpadded colon (`0:1b:63:84:45:e6`) or dotted Cisco (`aabb.ccdd.eeff`) form. Keep accepting: plain names (`lane-2`, `alpha`, `v1.2:x`, `release-1.2.3`), a 4 to 16 hex reference (`worker [3fa9c1]`, including 12 hex digits), and plain integers (task ids). Bare integers and two- or three-part numeric forms stay accepted on purpose (state it in a comment). Test every example in the cross-check's evidence both ways.
5. **Nit:** review N2, `_drain` accumulates a short `pread` instead of overwriting it.

## Pass K1e · the last test gaps, a load-proof concurrency test and a torn tail at the cap (lead, 2026-12-06)
Branch `p2/hooks`, base K1d as committed (the lead names the hash). Same files as K1. Echo review 24 failed K1d on one test gap; production passed every integrity, privacy and safety probe. The lead found the 1200-process test's wall-clock bound fails under heavy load on unchanged code, and the cross-check found one more untested guard and two rare loss paths. Evidence: `.tmp/lane-k/evidence-k1d/` (`agy-24.md`, `crosscheck-k1d.json`). Same rules as K1c and K1d: six questions and RED first for fixes; tests-only items show each mutant in a scratch copy under `.tmp/lane-k/`.
1. **Every clause of the address rule has a test that fails without it (blocking, tests only; review B1).** Add hostile examples so removing any one clause fails a test in all three layers: the any-order stripping loop (`2001:db8::1.:8080`, `aabb.ccdd.eeff:22.`, `AA:BB:CC:DD:EE:FF:22.`), the `/` split (`2001:db8::1/64`, `label/2001:db8::1/label`) and the `%zone` strip (`2001:db8::1.%zone`, `2001:db8:0:0:0:0:0:1:8080%en0`).
2. **The hook's inode check after locking has a test (blocking, tests only; cross-check MUT-C4).** A hook that opened the canonical file before the collector retired it, while a sibling has since created a fresh one, must not write into the retired inode; the test fails without `if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino): continue`. Also review M1: a test that fails if the final size check uses the stale `latest.st_size` instead of a fresh `fstat` under the lock.
3. **The concurrency test cannot fail because the machine is busy (blocking; the lead reproduced it on unchanged K1d code at load average about 130).** Keep its exactly-once, no-loss and no-corruption checks, but replace the 100-second wall-clock bound with a bound that does not depend on machine load (for example an outer subprocess timeout well above any realistic run, with the event counts as the real assertion), and say what bounds the run time.
4. **A dead writer's tail at the cap cannot block a session for good (minor; cross-check K1d-X18-1, X18-3).** When a separator is needed and the event does not fit under the cap, append the separator alone, so the torn line becomes one `adapter.unsupported` and the file can be retired; and when a file's incomplete tail has not grown for a while and no writer holds its lock (including a `.draining-*` file), the collector treats the tail as torn: one `adapter.unsupported`, then retire. Tests for both.
5. **IPv6 and MAC addresses joined to text (minor; review M2, cross-check ADDR-1).** Also refuse an IPv6 or MAC address that appears inside a value joined by `-`, `_`, `.` or `:` (for example `host-2001:db8::1`, `host_aa:bb:cc:dd:ee:ff`, `aabb.ccdd.eeff.local`, `0-1b-63-84-45-e6`), by scanning runs of hex digits, colons and dots (with an optional `%zone`) anywhere in the value, with the same stripping rules, in all three layers. Plain names, references and version-like labels from K1d item 4 must still pass.

## Pass K1f · one complete address check instead of a list of clauses; the quiet-tail clock (lead, 2026-12-06)

Base K1e as committed (the lead names the hash). Same files as K1e. Evidence: `.tmp/lane-k/evidence-k1e/` (`agy-34.md` is Echo review 34, FAIL; `crosscheck-k1e.json` is the lead's cross-check). Six questions and RED first.

**Lead resolution: replace, not patch.** This is the fourth round of address fixes, and each round has found new forms that get through. Together, review 34 and the cross-check found 635 accepted joined forms, plus addresses glued straight onto letters. The lead confirmed `2001:db8::1.com`, `fe80::1.arpa`, `aabb.ccdd.eeff.com`, `aa:bb:cc:dd:ee:ff.dev` and `aa:bb:cc:dd:ee:ff:cafe`, all accepted. The cause is structural. Runs only start after a join character, the greedy run takes in a trailing hex or decimal word, and candidates are only ever cut from the left. So `_address_free` is rewritten as one complete check, identical in all three layers. The privacy rule itself does not change: no IPv4, IPv6 or MAC address in any field. The owner chose metadata only.

1. **The address check (blocking; review 34 B1, B2; cross-check ADDR-K1e-1, ADDR-K1e-2, A11/A12, FP).** A value is refused if any of these holds:
   - (a) It contains four dot-separated numeric parts anywhere (the existing rule, kept).
   - (b) Inside any maximal run of the characters `[0-9A-Fa-f:.]`, wherever the run starts, with no join character required, some window of the run is an address. Cut the run into tokens at every `.` and `:`, keeping the separators. A window is any sequence of 1 to 10 consecutive tokens, with its separators. The window's first token may also be cut to any suffix of its last 4 characters, and its last token to any prefix of its first 4 characters. A window is an address when:
     - it parses as `ipaddress.IPv6Address` and contains at least one hex digit (so `::1`, `g::1`, `::1.ad` and `[::1]:22` are refused; only a bare `::` with no digits is not);
     - it is a colon MAC: six groups of 1 or 2 hex digits;
     - it is a Cisco dotted MAC: three groups of 4 hex digits;
     - or it is an IPv4-mapped form that (a) misses.
     A `%zone` that follows a run is ignored, never part of the window.
   - (c) It contains a dash MAC: six groups of 2 hex digits joined by `-`, with no letter or digit directly before or after.
   - Bound the work: windows of at most 10 tokens, and each value is at most 128 characters by the field patterns. Measure the worst case, which must be under 2 ms per value on 3.9.
   - Remove every clause the new check makes redundant, including the dead dash clause from review 34 B2. Keep the AST-parity test that proves the three copies are identical.
   - **Tests.** First, a seeded generated matrix of at least 5,000 hostile values, refused in every layer. Generate:
     - addresses: IPv4 dotted; IPv6 full, compressed, with embedded IPv4, with a zone, upper and lower case; MAC colon, padded and unpadded; dash; Cisco dotted;
     - on each side: nothing, a join character (`-`, `_`, `.`, `:`) with a word, or letters glued on;
     - words: plain (`com`, `dev`, `lan`), all hex (`cafe`, `ad`, `beef`) and all decimal (`12`).
     Second, every value review 34 and the cross-check list, refused in every layer. Third, a seeded generated matrix of at least 2,000 benign values, accepted in every layer, plus the kept forms: `lane-2`, `alpha`, `v1.2:x`, `release-1.2.3`, `release-1-2-3-4-5`, `worker [3fa9c1]`, `worker [0123456789ab]`, plain integers, `1.2.3`, `codex:lane-1`, `mcp__srv__tool`, `cafe-bead-face`, and hex digests of 7 to 40 characters.
     Report every mutant you apply to the new check and which test kills it.

2. **The 60-second quiet window cannot be fooled by the clock (blocking; review 34 B3, cross-check QT-CLOCK-1).** Measure a tail's quiet age with `time.monotonic()` inside one collector run. A collector restart starts the window again, which costs at most 60 s. Never use a stored wall-clock time for this. Tests cover a backward and a forward wall-clock step, and a restart.

3. **Untested checks get tests (blocking, tests only; review 34 B4, M2; cross-check H3c).**
   - The `st_mtime_ns` recheck in `_lock_quiet_tail` and in `poll`: a test with a same-size change, such as a write and rollback or `os.utime`, fails without each one.
   - A restart between the torn-tail `adapter.unsupported` emit and the unlink reports the tail exactly once.
   - The `not separator_needed` half of the cap guard: a clean file 1 to 10 bytes under the cap stays byte-identical after a hook runs, and no `adapter.unsupported` is emitted.

4. **Smaller points.**
   - `_drain(..., torn=True)` stops when the offset does not advance (review 34 M1); add a test.
   - The hook's retry loop is bounded by a `time.monotonic()` deadline of 100 ms, not by a count of sleeps (review 34 N2). Its worst case under persistent contention is then about 100 ms plus one sleep. Keep the existing contention tests.

Report to `.tmp/lane-k/report-k1f.md`.

**Lead resolution of the first K1f stop (2026-12-06).** The builder found that item 1(b)'s "at least two non-empty hex groups" contradicted the evidence values `g::1` and `::1.ad`, and the existing `[::1]:22` test. The rule is now: any window that parses as IPv6 and contains a hex digit is an address. This errs on the side of privacy, and loopback is refused like any other address. A value such as `mod::add` is now refused as well. That is accepted: refusing drops the field and never captures content. Continue from the provisional work already in the worktree.


## Pass K1g · contention never drops an event; the address tests that were missing (lead, 2026-12-06)

Base K1f as committed (the lead names the hash). Same files as K1f. Evidence: `.tmp/lane-k/evidence-k1f/`, holding `agy-42.md` (Echo review 42, FAIL) and `crosscheck-k1f.json`. Both found the new address check sound and fast: 0.4 ms worst case on 3.9, zero bypasses among the listed spellings, AST parity. Collector integrity is clean. Six questions and RED first.

1. **Lock contention alone never drops an event (blocking; review 42 B1, K1f-FLAKE-1, FLAKE-2; the cause of the lead's 1-in-17 failure).** K1f item 4's 100 ms monotonic deadline was the lead's mistake. Real 0.5 ms sleeps overshoot to 1 to 11 ms under load, so a hook could make only 5 to 12 attempts before giving up, and it lost an event to contention. The rule now:
   - keep retrying until both at least 201 attempts and at least 100 ms of monotonic time have passed;
   - make one final non-blocking attempt;
   - never run past a hard ceiling of 1 s monotonic.
   This keeps K1e's count guarantee and K1f's time floor. The ceiling bounds the hook, which runs async and never blocks Claude. Tests:
   - patch the hook's `time.monotonic` and `time.sleep`: a hook whose sleeps each take 10 ms still makes 201 attempts and writes its event when the lock frees on attempt 150;
   - the ceiling is honoured;
   - the 50-way real-process exactly-once test passes 20 runs out of 20 under 8 CPU-burning processes (lead-run if the sandbox refuses the load).
2. **Timing tests control time (blocking; review 42 B2, M2, K1f-FLAKE-2).** `test_busy_sibling_lock_is_retried_instead_of_dropping_event` and `test_persistent_contention_has_a_small_bounded_wait` patch `time.monotonic` and `time.sleep`. No test asserts against real elapsed time.
3. **The 8-group IPv6 path has tests (blocking; review 42 B3, MUT-WIN7).** Add uncompressed 8-group IPv6 values with long groups (for example `2001:db8:1234:5678:9abc:def0:1111:2222`, joined and glued) to the hostile values and the generated matrix, so that a window of 7 tokens fails in all three layers.
4. **Dash MACs as K1e refused them (blocking; ADDR-DASH).** Rule (c) becomes six groups of one or two hex digits joined by `-`, with no letter or digit directly before or after. `0-1b-63-84-45-e6` is refused again: move it back to the hostile list. A dash MAC glued to letters (`gaa-bb-cc-dd-ee-ff`) stays accepted, because it cannot be told apart from ordinary hyphenated words such as `release-1-2-3-4-5`, which stays benign. Say so in a comment.
5. **Hostname forms of addresses (minor; ADDR-BEYOND).**
   - Refuse exactly four decimal parts of 0 to 255 joined by `-` or `_`, with no further digit-joined part before or after (`ip-192-0-2-1`, `192_0_2_1`). `release-1-2-3-4-5`, with five parts, stays benign.
   - Refuse any value containing `ipv6-literal`.
   The same code goes in all three layers, with tests.
6. **Near-miss benign forms (minor; review 42 M1, nit N1).**
   - Add benign values that kill the colon-MAC endpoint and Cisco middle-length mutants: `:aa:bb:cc:dd:ee`, `aa:bb:cc:dd:ee:` and `aabb.ccd.eeff`.
   - Add a non-restart test for moving the quiet-tail anchor on rename.

Report to `.tmp/lane-k/report-k1g.md`.

## Pass K1h · the retry loop never spins; the last address-rule gaps (lead, 2026-12-07)

Base K1g as committed (the lead names the hash). Same files as K1g. Evidence: `.tmp/lane-k/evidence-k1g/`, holding `agy-45.md` (Echo review 45, FAIL) and `crosscheck-k1g.json` (minor findings only). Six questions and RED first.

1. **The retry loop always sleeps between attempts (blocking; review 45 F2).** Once elapsed time passes 0.9 s, K1g skips the sleep and can spin up to 200 back-to-back attempts, starving its siblings. The rule:
   - every attempt except the last sleeps;
   - the sleep is shortened so it never runs past the 1 s ceiling;
   - the 201-attempt and 100 ms floors stay, but the ceiling wins over the attempt floor;
   - no attempt is made without a sleep before it, except the final non-blocking attempt.
   Tests with patched `time.monotonic` and `time.sleep`: no two consecutive attempts without a sleep between them, and the ceiling is never passed.
2. **The retry guards fail without themselves (blocking; review 45 F3).**
   - `if attempts and not final_attempt` must fail when it becomes `if attempts`: the final attempt never sleeps.
   - The pacing condition must fail when it is removed.
   Use fake clocks where the floors are reached before 0.9 s, so the pacing branch is reached.
3. **The hostname rule cannot be fooled by a digit glued to letters (minor; review 45 F1, ADDR-GLUED-DIGIT).** A chain of decimal parts starts and ends only at a boundary that is not a letter or a digit. `node1-10-0-0-5`, `ec2-192-0-2-1`, `ipv4-192-0-2-1`, `host1-192-0-2-1`, `vm0_192_0_2_1`, `v4-10-0-0-1x`, `192-0-2-1-2a` and `192-0-2-1-1st` are all refused in all three layers. `release-1-2-3-4-5` and `v1-2-3` stay benign. Glued-letter cases are refused, consistently with `v-10-0-0-1`.
4. **The last mutants (minor; review 45 F4, F6, MUT-DASH-LAST-PADDED).**
   - An unpadded last dash-MAC group (`00-1b-63-84-45-6`, `a-b-c-d-e-f`) is a hostile value.
   - Cisco near-miss benign values: `aabb.ccdde.eeff`, `aab.ccdd.eeff`, `aabb.ccdd.eef`.
5. **No real elapsed-time assertions (minor; review 45 F5).** `test_hook_own_time_in_process` and `test_cli_zero_exit_silence_smoke` use `time.process_time` or a fake clock, never `perf_counter`.
6. **Out of scope, recorded.** Addresses written with non-standard separators, such as `192:168:1:1`, `aa_bb_cc_dd_ee_ff` or dash IPv6 without `ipv6-literal` (cross-check ADDR-BEYOND-SEPARATORS), are not refused. They are not standard notations, and the owner has not asked for them. Leave them out.

Report to `.tmp/lane-k/report-k1h.md`.

## Pass K1i · one symmetric hostname rule; the rename stays under the lock (lead, 2026-12-07)

Base K1h as committed (the lead names the hash). Same files as K1h. Evidence: `.tmp/lane-k/evidence-k1h/`, holding `agy-46.md` (Echo review 46, FAIL) and `crosscheck-k1h.json`. Six questions and RED first.

1. **One symmetric hostname rule (blocking; review 46 F1, F2, ADDR-LEADING-GLUED-LETTER).** K1h's lookbehind drops a first part that is glued to letters but keeps a glued last part. So `ip192-0-2-1`, `v10-0-0-1`, `x192-0-2-1`, `host192_0_2_1`, `ip192-0-2-1.lan` and `rc1-2-3-4` now pass, although K1g refused them. Replace the regex with this rule, the same in all three layers:
   - Split the value into tokens on `-` and `_`.
   - For each maximal run of consecutive all-digit tokens, build the extended run: the trailing digits of the token just before the run, if that token ends in digits after letters (`ip192` gives `192`); then the run itself; then the leading digits of the token just after it (`1x` gives `1`).
   - Refuse if the extended run has exactly four parts, all 0 to 255.
   - Also refuse if it has more than four parts and dropping one or both glued edge parts (never a whole all-digit token) leaves exactly four parts, all 0 to 255.
   - Tokens joined by other separators, such as `.lan` or `:x`, end the run.
   - Hostile, refused in all three layers: `ip192-0-2-1`, `v10-0-0-1`, `x192-0-2-1`, `ip10-0-0-5`, `host192_0_2_1`, `ip192-0-2-1.lan`, `node1-10-0-0-5`, `ec2-192-0-2-1`, `ip192-0-2-1x`, `ip192-0-2-1-999host`, `v1-2-3-4`, `rc1-2-3-4`, `1-2-3-4rc`, `192-0-2-1x`, `v4-10-0-0-1x`, and the forms K1g already refused.
   - Benign, accepted: `release-1-2-3-4-5`, `v1-2-3`, `1192-0-2-1`, `192-0-2-1256`, and every existing benign value.
   - Add these to the generated matrix as well, with letters glued on each side and on both, and remove the lookbehind clause. Report every mutant of the new rule and which test kills it.
2. **The quiet-tail rename happens under the exclusive lock (blocking, tests only; MUT-RENAME-WHILE-LOCKED).** Add a test that fails when the unlock moves before `os.rename`. A hook that takes the lock between the unlock and the rename appends to the retired inode, and the torn tail is then reported twice. The cross-check's race probe is under `.tmp/xcheck38/`: read it, but write your own test.
3. **The ceiling boundary (minor; review 46 F3).** Add a test that fails when `elapsed >= APPEND_CEILING` becomes `>`: an attempt at exactly 1.0 s must not sleep.
4. **Nits from the cross-check:** take them where cheap, and list the rest in the report.

Report to `.tmp/lane-k/report-k1i.md`.

## Pass K1j · the left edge is any trailing digits (lead, 2026-12-07)

Base K1i as committed (fce6f5c). Same files as K1i. Evidence: `.tmp/lane-k/evidence-k1i/lead-probe.md`. Six questions and RED first.

1. **The left edge does not need a letter (blocking; a regression from K1h).** K1i takes the left edge only when the previous token ends in digits after a letter, as the K1i brief worded it. So `x.192-0-2-1`, `x:192-0-2-1`, `build 192-0-2-1`, `a.10-0-0-5.b`, `n_.192-0-2-1` and `x 192-0-2-1 y` pass all three layers, although K1h refused them. The left edge is the trailing digits of the token just before the run, whatever precedes those digits inside the token (a letter, `.`, `:` or a space). That token is never all digits, because then it would be part of the run. The right edge is unchanged. Dropping a glued edge is still allowed, so `release-1-2-3-4-5` and `1192-0-2-1` stay benign.
2. **The matrix covers every allowed neighbour (blocking, tests).** For each character the validated fields allow next to a run (a letter, a digit, `.`, `:`, a space, `-`, `_`), generate hostile values with that character on the left, on the right and on both sides. Do this for runs of 4 and of 5 parts, in all three layers, and in every field that runs the check (ids, names, recipients). Add a mutant for each, including "left edge only after letters" (K1i's rule), and report which test kills it.
3. Keep everything K1i added.

Report to `.tmp/lane-k/report-k1j.md`.

## Pass K1k · the run scan and the left edge pinned; numbers above 255 end a run (lead, 2026-12-07)

Base K1j as committed (a3c1223). Same files as K1j. Evidence: `.tmp/lane-k/evidence-k1j/`, holding `agy-49.md` (Echo review 49, FAIL, tests only) and `crosscheck-k1j.json` (no blockers). Six questions for the fix, and RED first.

1. **Every run is scanned (blocking, tests; review 49 F1).** A value with a benign number run first and an address run second is refused, in all three layers. The test fails when `start = stop` becomes `break`.
2. **The left edge is the trailing digits (blocking, tests; review 49 F2).** The test fails when the `$` anchor is dropped from the left-edge match. Example: `x1y192-0-2-1` must use `192`, not `1`.
3. **A whole number above 255 ends a run (a fix; the cross-check's ADDR-K1j-PORT-SUFFIX). Lead decision, within the privacy scope.** Split each digit run at any all-digit token whose value is above 255, then apply the K1j rule to each piece. These become refused: `ip-10-0-0-1-8080`, `10-0-0-1-443`, `10_0_0_1_8080`. These stay allowed:
   - `release-1-2-3-4-5` (no token above 255);
   - `1192-0-2-1` and `192-0-2-1256`;
   - dates such as `2026-12-07` and `2026-12-07-1030`.

   A five-part run of numbers all at or below 255 (`ip-10-0-0-1-22`) stays allowed, as K1g decided. List that in the report as the known remaining limit. Apply it identically in all three layers. Add it to the generated matrix, and report the new mutants and the tests that fail on them.
4. **The retry test cannot hang (nit; XC49-N1).** `test_retry_ceiling_is_rechecked_after_an_oversleep` gets the same attempt cap as the other pacing tests, so it fails rather than hangs under the no-pacing mutant.
5. **Note for later (no change here).** `codex_hook.py` and `agy_hook.py` (lanes C and A) copy this rule. K2 will move it into one shared module, so all five copies stay identical.

Report to `.tmp/lane-k/report-k1k.md`.

## Pass K1l · the 255 bound on glued edges pinned (lead, 2026-12-07)

Branch `p2/hooks`, base K1k as committed (fad1c39 before the rebase). Tests only. Evidence: `.tmp/lane-k/evidence-k1l/agy-56.md` (Echo review 56: FAIL on F1 only; production sound, 0 bypasses, 10/10 full suite and loaded 50-way runs). The lead reproduced F1.

1. **The 255 bound on glued edges fails a test (blocking; review 56 F1).** Since K1k, whole tokens above 255 end a run before the four-part check, so the old 256 controls no longer reach the `all(int(part) <= 255 for part in chain)` check. The mutant `<= 256` (and anything up to `<= 1191`) survives all 102 hook tests in all three layers, yet it refuses ordinary labels such as `sha256-1-2-3`, `ip256-0-2-1`, `192-0-2-256x` and `1-2-3-256.lan`. Add benign glued-256 controls on both edges, at least those four, asserted allowed in `lab_hook`, the collector and the hub store. Show the mutant fails on both edges in each layer, and that `<= 254` also fails a test.
2. **Known limits, recorded, no change (review 56 F2 and F3, minor, fail closed).** A label whose number run after a token above 255 has four parts of 255 or less is refused, for example `2026-12-07-10-30` or `pr-1024-1-2-3-4`; and a five-part low label with a glued suffix, such as `release-1-2-3-4-5 [3fa9c1]`, is refused. Both fail closed: the field is left out, nothing leaks. Telling a timestamp from an address is not possible in general, so this stays. Add one test that pins each as refused, so a later change to it is deliberate.

Run the hook suites, the full Python suite on both Mac interpreters (`/usr/bin/python3` and `/opt/homebrew/bin/python3`) and Node. Report to `.tmp/lane-k/report-k1l.md`.
