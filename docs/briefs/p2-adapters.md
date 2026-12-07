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

## Pass K2 (lane K, after K1 merges; written later)

The collector gets `codex-hook` and `agy-hook` adapters on the same inbox, with source prefixes `codex-` and `agy-`. The hub accepts `harness` values `codex` and `agy` under this contract, with the optional fields above.

Report each pass to `.tmp/lane-<x>/report-<pass>.md`. Verification as in `docs/briefs/p4-lane-p.md` (both Python versions available on the Charlie; say which).

### A1b · the macOS failure (lead, 2026-12-07)

The lead ran A1 on macOS, under Python 3.9.6 and 3.15.2. One test fails on both, and passes on Linux: `test_mapped_events_are_metadata_only`, case `kind='subagent.start', fields={'agent_id': 'child-1', 'parent': 'session-1'}`. It reads back `'turn.stop'` instead of `'subagent.start'`. Find the cause with the six questions. It may be order dependence (macOS lists directory entries in a different order from Linux), or something in the hook itself.
- If the hook is wrong, fix the hook, RED first.
- If the test depends on listing order or on an earlier case's files, make it order-independent, and add a test that fails if order ever matters again (for example, list entries in reverse).

The lead reruns the suite on the Mac. Keep everything else from A1. Report to `.tmp/lane-a/report-a1b.md`.
