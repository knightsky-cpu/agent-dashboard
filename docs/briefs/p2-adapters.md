# P2 · Codex and agy observer hooks (lead, 2026-12-07)

For: the Codex builders of lane C (Codex hook) and lane A (agy hook) on the Charlie. `AGENTS.md` applies, including its "Builders on the Charlie" rule. Read first:
- `docs/p2-design.md`, especially "Codex and agy (owner decisions, 2026-12-07)", D9 and D10;
- `docs/briefs/p2-lane-k.md`, the rules every K1 pass added;
- `skill/scripts/lab_hook.py`, the Claude observer, with `tests/test_lab_hook.py`.

Your program follows `lab_hook.py`'s rules wherever they apply, line by line: bounded stdin, allow-listed metadata only, the three-layer address check, no stdout or stderr, always exit 0, the append and lock protocol, the size caps and the retry budget. Reuse its logic by copying it into your own file, and keep both in step (the lead will later move shared code into one module). Do not import from `lab_hook.py` and do not change it.

Evidence (read only) is in `.tmp/lane-<x>/evidence/` in your clone: the Bravo research report for your harness, its payload inventory or schemas, and the shape captures from the lead-run experiments. Field names and types come from these. Never invent a field. A field the evidence does not show is treated as absent.

## The shared inbox contract (both lanes, so the collector and hub can accept both)

- **File:** `$LAB_COLLECTOR_HOME/inbox/<harness>-<session_id>.jsonl`, where `<harness>` is `codex` or `agy`. Default home `~/.lab-collector`. Same modes, `O_NOFOLLOW`, locking and caps as `lab_hook.py`.
- **Line:** `{"v":1,"kind":K,"ts":T,"data":D}`. It is compact JSON of at most 4096 bytes, ending in a newline. `D` always has `harness` (`"codex"` or `"agy"`), `session_id` and `hook_pid` (`os.getppid()`; the hook command uses `exec`, so this is the harness process). It may also carry `lab` from the `LAB_*` environment, as Claude's does.
- **Kinds and data.** A field marked `?` is optional and is written only when the payload gives a typed value for it. It is never guessed.

| Kind | Data beyond the common fields |
|---|---|
| `tool.start` | `tool_name`, `tool_use_id` |
| `tool.end` | `tool_name`, `tool_use_id`, `ok?` (bool) |
| `subagent.start`, `subagent.stop` | `agent_id`, `agent_type?`, `parent?` (the parent session id) |
| `compaction` | `trigger` (`manual` or `auto`) |
| `turn.stop` | `ok?` (bool), `error_type?` (one word from a fixed, reviewed list) |

- **Not in this phase:** `approval.wait`. Neither harness reliably reports a decision that is still pending (Codex's PermissionRequest can come before an automatic approval). `message.send` and `task.*` are also excluded, and so are model-request and invocation events.
- **Every identifier and name** goes through the same pattern and address checks as Claude's. Content fields are never read into the output: arguments, results, errors as text, paths, the last user input, the cwd, transcripts, prompts and messages.

## Pass C1 · `codex_hook.py` (lane C, Charlie)

Files (new only): `skill/scripts/codex_hook.py`, `tests/test_codex_hook.py`.
- An async Codex command hook (D9). Map the hooks to the contract:
  - PreToolUse → `tool.start`.
  - PostToolUse → `tool.end`. Set `ok` only from a typed status field that the schema shows means success or failure. Hook completion is not success.
  - SubagentStart and SubagentStop → `subagent.*`, with `agent_type` and `parent` from their typed fields.
  - PreCompact → `compaction`.
  - Stop → `turn.stop`, with `ok` only if typed.
  - Everything else, including SessionStart, Pre/PostModelRequest and PermissionRequest, writes nothing.
- Use the field names from the Codex 0.172 schemas in the evidence. Codex 0.174 is installed on the Charlie: note any difference in `codex --help` or its schemas, but do not run a Codex session.
- Tests: every mapped event, from synthetic payloads built from the schema shapes; adversarial content in every content field (it must never appear in the output); hostile identifiers; the address forms from K1i and K1j; caps; locking under parallel hooks (the 2-, 5- and 50-way real-process tests, as K1 did); exit 0 and silence on every failure; and a stdin that never closes is bounded.
- In the report, list the exact hook block for `~/.codex/hooks.json` that installs it: async, a 2-second timeout, `exec /usr/bin/python3 -I -B <path>`. Do not apply it.

## Pass A1 · `agy_hook.py` (lane A, Charlie)

Files (new only): `skill/scripts/agy_hook.py`, `tests/test_agy_hook.py`.
- A synchronous agy command hook, capped at 1 second (D10). It must finish well inside that: measure it and report the 99th percentile. Its stdout must be empty, or the single neutral reply the evidence shows agy accepts without changing anything. It never returns a decision, an override, a permission change, injected steps or a termination. Say which reply you chose, and why, from the `hooks` and `hooks-silent` captures.
- Map the hooks to the contract:
  - PreToolUse → `tool.start` (`toolCall.name`, `toolCall.id`).
  - PostToolUse → `tool.end`. `ok` is false when the typed `error` is present and non-empty, and true when it is absent or empty. The error's text is never copied.
  - Stop → `turn.stop`. `error_type` comes from `terminationReason`, only if it is in the reviewed list you derive from the docs. `ok` comes from that list.
  - SessionStart whose `rootConversationId` differs from its `conversationId` → `subagent.start`, with `agent_id` = conversationId and `parent` = rootConversationId.
  - Everything else, including Pre/PostInvocation and a root SessionStart, writes nothing. There is no compaction hook.
- `session_id` is the `conversationId`.
- Tests as in C1, plus: the reply is always neutral, the time stays under the cap with a slow disk (fake it), and a `lastUserInput` holding hostile content never leaks.
- In the report, give the exact fragment for `~/.gemini/config/hooks.json` that installs it, with `exec`, `timeout: 1` and the six events it needs. Do not apply it.

## Pass K2 · one shared address rule; the collector and hub accept Codex and agy (lane K2, Charlie; lead, 2026-12-07)

Branch `p2/k2`: main (with lane K merged) plus the Codex lane (C1 to C3) and the agy lane (A1 to A4) on top, built by the lead; the lead names the hash. Built on the Charlie in a lane clone, work left uncommitted. Evidence: `.tmp/lane-k2/evidence/` (the K1k cross-check, the K1l/A3/C2 cross-check, and the C3 and A4 reports). Today `test_codex_hook.py` and `test_agy_hook.py` each fail one test, the address-rule parity check against `lab_hook.py`, because K1k changed the Claude hook's rule after C1 and A1 copied it. That is expected, and this pass ends it.

1. **One address rule (blocking).** Move the address rule (`_address_free` and its helpers) into one new module, `skill/scripts/lab_address.py`, used by `lab_hook.py`, `codex_hook.py`, `agy_hook.py`, `collector.py` and `hub_store.py`. The behaviour is K1k's rule exactly, as `lab_hook.py` has it on main.
   - The hooks run as `python3 -I <dir>/<hook>.py`, and `-I` keeps the script's folder off `sys.path`. Each hook adds its own folder (`os.path.dirname(os.path.realpath(__file__))`) and nothing else, then imports the module. If the import fails, the hook drops the event silently and exits 0, like any other failure: test it.
   - Replace the parity tests with: the rule's own tests in one place (move the existing address cases there, none dropped); and for each of the five consumers, a test that it refuses an address and keeps a plain label through the shared module.
   - Keep Python 3.9 syntax for now.
2. **The collector reads Codex and agy (blocking).** `codex-hook` and `agy-hook` adapters on the same inbox (`codex-<session_id>.jsonl`, `agy-<session_id>.jsonl`), with source prefixes `codex-` and `agy-`, the same offsets, partial-line, malformed-line, rename and delete rules as the Claude adapter, and the contract's optional fields only.
3. **The hub accepts `harness` values `codex` and `agy` (blocking)** under the shared contract, with the existing kinds. A Codex turn whose Stop never arrives shows its outcome as unknown (D9). Tests at the hub.
4. **Known gaps from the cross-checks (minor):**
   - Addresses written with mixed dots and hyphens or underscores (`10.0-0-1`, `10_0.0.1`, `ip-10.0-0-1`) pass today. Refuse them in the shared rule, with tests, and keep ordinary dotted versions (`1.2.3-rc1`) allowed.
   - One event in 200 was lost once at a load average near 86 (`test_real_parallel_hooks_deliver_exactly_once_during_frequent_retirement`). Reproduce it under 8 CPU burners you start and stop by exact pid. If it is real, find the cause and stop and report before changing the append or retirement protocol; if it is the test, fix the test.

Run the hook, collector and hub tests 10 times, the full Python suite on both interpreters you have, and Node. Report to `.tmp/lane-k2/report-k2.md`.

Report each pass to `.tmp/lane-<x>/report-<pass>.md`. Verification as in `docs/briefs/p4-lane-p.md` (both Python versions available on the Charlie; say which).

### A1b · the macOS failure (lead, 2026-12-07)

The lead ran A1 on macOS, under Python 3.9.6 and 3.15.2. One test fails on both, and passes on Linux: `test_mapped_events_are_metadata_only`, case `kind='subagent.start', fields={'agent_id': 'child-1', 'parent': 'session-1'}`. It reads back `'turn.stop'` instead of `'subagent.start'`. Find the cause with the six questions. It may be order dependence (macOS lists directory entries in a different order from Linux), or something in the hook itself.
- If the hook is wrong, fix the hook, RED first.
- If the test depends on listing order or on an earlier case's files, make it order-independent, and add a test that fails if order ever matters again (for example, list entries in reverse).

The lead reruns the suite on the Mac. Keep everything else from A1. Report to `.tmp/lane-a/report-a1b.md`.

## Pass C2 · the Codex hook's controls each fail a test (lane C, Charlie; lead, 2026-12-07)

Base C1 as committed (`fff3ae8`). Same two files. Evidence: `.tmp/lane-c/evidence-c1/agy-54.md` (review 54, FAIL, tests only, production sound). For each item, show the mutant in a scratch copy and name the test that fails on it. A production change is allowed only where a test proves a defect, with the six questions.
1. **The stdin byte cap (F1).** Use over-cap and exactly-at-cap inputs that are valid JSON, on both the descriptor path and the in-memory path.
2. **The multi-chunk read (F2).** The reassembly (`chunks.append`) and the shrinking `select` timeout each fail a test.
3. **The PreCompact `trigger` allow-list (F3).** Free text is never written.
4. **Which fields use `_id` and which use `_name` (F4).** Each contract field and `LAB_*` field rejects values that only the other pattern allows. Kill all 7 swaps.
5. **Compact JSON and the default home (F5).** Assert exact compact separators. Test the `~/.lab-collector` default with `HOME` pointed at a temp folder, never the real home.
6. **Minors (F6, F7, N1).** Behavioural tests for the six `_append` guards (symlink, FIFO, mode, inode, cap, separator), so they do not rely only on AST parity. Add the exact line-cap boundary. Add the 3.9 `violations` check that `test_lab_hook.py` uses.
Report to `.tmp/lane-c/report-c2.md`.

## Pass A2 · the agy hook's controls each fail a test (lane A, Charlie; lead, 2026-12-07)

Base A1 and A1b as committed (`f0fc880`). Same two files. Evidence: `.tmp/lane-a/evidence-a1/agy-55.md` (review 55, FAIL, tests only). Same rules as C2.
1. **D10's time budget (F1, blocking).** A test fails when `RUNTIME_BUDGET` reaches or passes agy's 1 s timeout. Use a fake clock and a slow stage, never real sleeps near 1 s. Also state the measured p99 again.
2. **Event counts (F2).** Each Stop and PostToolUse case asserts that exactly one line, of the right kind, was added. Kill the two event-dropping mutants.
3. **Which fields use `_id` and which use `_name` (F3).** All 8 validated fields.
4. **The default home (F4).** Use a temp `HOME`, never the real one.
5. **Per-field `LAB_*` validation (F5).** One valid and three invalid fields, in each combination that matters.
6. **Compact JSON (F6)** and **the exact 1 MiB input boundary (F7):** `>` versus `>=`.
7. **Minors and nits (F8 to F11).** The `MAX_LINE_BYTES` value and its `<=` boundary; remove or use `EVIDENCE_ADDRESSES`; behavioural symlink and FIFO tests; the SIGALRM cleanup window; the `os.stat` FileNotFoundError retry.
Report to `.tmp/lane-a/report-a2.md`.

Both lanes: K1k changed the Claude hook's address rule (whole numbers above 255 end a run). Do not copy it now. Pass K2 moves the rule into one shared module for all three hooks.

## Pass A3 · the agy hook's last two controls fail a behaviour test (lane A, Mac; lead, 2026-12-07)

Branch `p2/agy-hook`, base A2 as committed (ec8dfb9). Tests only. Built in `.worktrees/lane-agy` on the Alpha. Evidence: `.tmp/lane-agy/evidence-a3/agy-59.md` (Charlie review 59: FAIL on F1 and F2; production, privacy and the A2 alarm fix are clean). The lead reproduced both: each mutant passes every behaviour test, and F2 is caught only by the AST parity test, which is not a behaviour test.

1. **`main()`'s outer `except BaseException` (blocking; F1).** Narrowing it (for example to `except ZeroDivisionError`) or removing it passes all 58 tests. Add a test where a failure that only the outer guard catches (for example `signal.signal` or `signal.setitimer` raising while the alarm is installed, or a BaseException escaping the inner stages) still ends with return 0, no stdout or stderr and no partial write.
2. **The inbox file's `O_NOFOLLOW` (blocking; F2).** Add a behaviour test with a dangling symlink in place of the inbox file: the hook must never create its target. C2's `test_dangling_inbox_file_symlink_never_creates_its_target` in `tests/test_codex_hook.py` shows the shape; write your own.
3. **Minors F3 to F5.** A pre-existing 0644 inbox file ends 0600 after an append (F3); an explicitly empty `LAB_COLLECTOR_HOME` drops the event and never touches the default home (F4); a newly created home directory is 0700 (F5).

Show each mutant fails a behaviour test with the AST parity test excluded. Run the hook tests, the full Python suite on `/usr/bin/python3` and `/opt/homebrew/bin/python3`, and Node. Report to `.tmp/lane-agy/report-a3.md`.

## Passes C3 and A4 · the last hook controls fail a behaviour test (lanes C and A, Bravo; lead, 2026-12-07)

Tests only, no production change. Built on the Bravo in lane clones (`~/lab-lanes/lane-c3`, `~/lab-lanes/lane-a4`), work left uncommitted. Evidence: `.tmp/research/p2-x61/crosscheck-k1l-a3-c2.json` in your clone (the cross-check of K1l, A3 and C2; read your lane's entries). The Claude hook (lane K) is merged into main, so both lanes are rebased on main: C is C1 and C2 on main; A is A1, A2 and A3 on main. An AST or source parity test is not a behaviour test: each mutant below must fail a test with the parity tests excluded, on both `python3` and `/usr/bin/python3` where present, and on Linux.

**C3 (Codex hook, `tests/test_codex_hook.py`):**
1. **The rollback's `except BaseException` (blocking; X61-1 c2).** Narrowing it to `except Exception` survives. Add a test where `os.write` writes part of the event and then raises a BaseException that is not an Exception (KeyboardInterrupt): `main` returns 0 and the inbox file is byte-identical to before.
2. **`S_ISREG` on macOS (minor; X61-4 c2).** On macOS `flock` on a FIFO fails first, so the FIFO test passes without `S_ISREG`. Patch `flock` to Linux behaviour (succeeds) in a FIFO test so removing `S_ISREG` fails it on both systems.
3. **Review 58 and cross-check minors:** `if home is None` versus `if not home` (an empty `LAB_COLLECTOR_HOME` drops the event and never touches the default home); a newly created home is 0700; the exact-deadline boundary (`remaining <= 0`; make the fake clock land exactly on zero); the `ipv6-literal` check is case-insensitive (an upper-case hostile fixture); the post-lock `os.stat(..., follow_symlinks=False)` (a symlink to the retired inode at the name gets 0 bytes).

**A4 (agy hook, `tests/test_agy_hook.py`):**
1. **Disarm before restore (blocking; X61-1 a3).** Swapping `setitimer(ITIMER_REAL, 0)` and `signal.signal(SIGALRM, previous)` survives. Add a test that fails on the swap, for example one that checks the timer is (0, 0) at the moment the previous handler is reinstalled, or fakes an expiry inside the restore call.
2. **Create mode 0600 (blocking; X61-2 a3).** A file the hook creates but never locks keeps its creation mode. Under umask 022 with `flock` always busy until the ceiling, the inbox file must be 0600.
3. **`S_ISREG` on macOS (blocking; X61-3 a3).** As C3 item 2: with `flock` patched to Linux behaviour, a FIFO in place of the inbox file gets no write and `flock` is never called.
4. **Minors:** the post-lock `os.stat(..., follow_symlinks=False)` (X61-4); `test_persistent_contention_has_a_small_bounded_wait` must not depend on the real 0.5 s alarm under CPU load: patch the runtime budget or `setitimer` in that subtest (X61-5).

Each lane: report every mutant above with the test that kills it, idle and under 8 CPU burners you start and stop by exact pid. Run the hook tests 10 times, the full Python suite and Node. Report to `.tmp/lane-<c3|a4>/report.md`.

## Pass K2b · the K2 controls each fail a behaviour test (lane K2, Charlie; lead, 2026-12-07)

Base K2 as committed (720d4a7, on branch `p2/k2`). Tests only. Evidence: `.tmp/lane-k2/evidence/agy-77.md` (review 77: FAIL on F1 to F5; production sound). Each item: show the mutant in a scratch copy and the behaviour test that kills it, with the parity tests excluded, on both interpreters.
1. **The collector refuses an unknown hook kind (F1):** a `message.send` line from Codex must not reach the spool.
2. **The hub's `adapter.unsupported` exception (F2):** test through `Store.ingest` with the real adapter name, not `_data` with the default.
3. **The hub's hook-adapter set and the shared-kinds check (F3):** an `agy-hook` envelope with a kind outside the shared list is refused; dropping `agy-hook` from the set or the kinds check fails a test.
4. **`agent=False` for Codex and agy metadata (F4):** an `agent_id` in a Codex or agy hook event is never stored where an agent id from a trusted source would be.
5. **The mixed-separator rule scans every match (F5):** `2026-10.0-0-1` and the review's other cases are refused; a first-match-only scan and a consuming (non-lookahead) match each fail a test.
6. **Minors:** F6's defence-in-depth guards where reachable; record F7 (versions such as `1.2.3-1` or `python-3.9.6-1` are refused, fail closed) as a known limit with one pinning test.

**Memory rule:** run every test command inside `bash -c 'ulimit -v 6000000; exec timeout 600 python3 -I -B -m unittest ...'`, at most two at a time, mutants one after another. Report to `.tmp/lane-k2/report-k2b.md`.

## Pass K2c · the last K2 gaps before the merge (lane K2, Charlie; lead, 2026-12-07)

Base K2b as committed and rebased on main (the lead names the hash). Review 79 passed K2+K2b; these come from the lead's K2 cross-check and review 79's minors. Evidence: `.tmp/lane-k2/evidence/agy-79.md`. Tests first; production changes only where an item says so. Same files as K2, plus `docs/p1-design.md` for item 4.

1. **The mixed-separator refusal through each hook (blocking; cross-check X1).** Today only a parity check ties the hooks to `lab_address`. For each of `lab_hook.py`, `codex_hook.py` and `agy_hook.py`, a behaviour test runs the hook's `main()` (or the script under `python3 -I`) with a payload whose otherwise-allowed field carries a mixed-separator address (for example `10.0-0_1` forms) and asserts the field never reaches the inbox, while a benign label in the same field still does. Each test must fail when that hook's call to the shared rule is bypassed.
2. **The collector drops a Claude-only `agent_id` for Codex and agy (blocking; cross-check X2).** The hub side is tested (review 77 F4). Add the collector side: a Codex and an agy inbox line carrying `agent_id` reach the spool without it. The test must fail when the collector lets it through.
3. **Review 79 minors.** M1: `error_type: "NO_TOOL_CALL"` on an agy Stop survives the collector and the hub (assert it, in both). M2: a `claude-*.jsonl` inbox line with an unknown kind is dropped without an exception and the next good line still arrives; if it raises today (a `KeyError` in `ClaudeHooks.poll()`), that is a production fix: drop the line, RED first.
4. **The install text (cross-check X4).** `collector.py` and `hub_store.py` now import `lab_address.py` from their own folder. Update the install and deploy text in `docs/p1-design.md` so `lab_address.py` is copied beside `collector.py` and beside each hook script. Docs only.

Not in scope: review 79's M3 false positives (fail-closed, metadata dropped, nothing leaked) and N1. Note them in the report as known.

Report to `.tmp/lane-k2/report-k2c.md`.
