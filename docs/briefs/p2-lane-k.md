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
