# P2 design: observer hooks (owner decisions, 2026-12-06)

P2 turns harness hooks into real events, so the dashboard sees tool calls, sub-agent starts and stops, hand-offs between agents and approvals, and the Holo Space graph can draw real agent-to-agent trails. It extends the P1 event spine (`docs/p1-design.md`); everything P1 says about the collector, the spool, `read`, the hub and the page still holds unless this file changes it.

## Owner decisions

| # | Decision |
|---|---|
| D6 | Hooks are opt-in, installed one machine and one harness at a time, each install shown to the owner first and run or approved by the owner. **First: Claude on the Alpha.** |
| D8 (P2) | **Metadata only.** Hooks capture event kind, tool name, timing, success or failure, session, agent and parent identifiers, sub-agent and hand-off links. **Never** prompts, tool inputs, tool outputs, messages, assistant text, task descriptions, compaction summaries, file contents, commands, paths, or anything from transcript files. (This narrows the earlier "metadata plus redacted commands": no command capture in P2.) |
| D7 | Coordinators may launch lanes with `LAB_AGENT_ID`, `LAB_ROLE`, `LAB_TASK_ID`, `LAB_PARENT_AGENT`; the hook copies them as **declared** identity when present. Running lanes are never restarted for this. |

## Shape

```
harness (claude) ──hook──▶ lab_hook.py ──append──▶ ~/.lab-collector/inbox/claude-<id>.jsonl
                                                        │
collector.py (new ClaudeHooks adapter tails the inbox) ◀┘ ──spool.emit──▶ spool ──read──▶ hub ──SSE──▶ page
```

- **The hook never touches the spool.** The spool has one writer with a lock and reserved sequence numbers (P1 §5). The hook appends one line to an inbox file; the collector's adapter reads it, validates it again, and emits through `spool.emit` with `source.adapter = "claude-hook"`.
- **The hook is an observer.** It is installed as a user-level `async` command hook in `~/.claude/settings.json` (never a project file), reads stdin once, writes nothing to stdout or stderr, always exits 0, never blocks or alters the agent, never uses the network, and finishes in milliseconds. A hook failure loses one event, never a tool call.
- **Redaction happens on the machine, in the hook, by allow-list.** The hook builds each output line only from named metadata fields; content fields are never read into the output, whatever the event. The adapter re-checks the same allow-list, and the hub checks again (P1 rule: every layer validates).

## New event kinds (data keys; every string capped, identifiers pattern-checked)

| Kind | From Claude hook | Data |
|---|---|---|
| `tool.start` | PreToolUse | `harness, session_id, agent_id?, tool_name, tool_use_id` |
| `tool.end` | PostToolUse, PostToolUseFailure | the above plus `ok` (bool), `duration_ms?` |
| `subagent.start` | SubagentStart | `harness, session_id, agent_id, agent_type` |
| `subagent.stop` | SubagentStop | same |
| `message.send` | PreToolUse of a messaging tool (`SendMessage`) | `harness, session_id, agent_id?, tool_use_id, recipient` (an identifier only, pattern-checked; never the message) |
| `approval.wait` | PermissionRequest, Notification `permission_prompt` | `harness, session_id, agent_id?, tool_name?` |
| `task.create`, `task.done` | TaskCreated, TaskCompleted | `harness, session_id, agent_id?, task_id, teammate_name?` (never subject or description) |
| `turn.stop` | Stop, StopFailure | `harness, session_id, agent_id?, ok, error_type?` (the error type word only) |
| `compaction` (existing) | PreCompact | `harness, session_id, trigger` (`manual` or `auto`) |

Every hook event also carries `hook_pid` (the hook's parent process id, for the hub's existing pid join) and, when present and valid, `lab: {agent_id, role, task_id, parent}` from the `LAB_*` environment (declared identity; the envelope's provenance stays `observed`, and the page shows the `lab` fields as declared).

## Limits

- Inbox: `$LAB_COLLECTOR_HOME/inbox/` (0700), one file per harness and session (0600), opened with `O_APPEND | O_CREAT | O_NOFOLLOW`, one `write()` per line, each line at most 4096 bytes, a per-file size cap after which the hook drops events, stdin read capped. The adapter consumes complete lines only, keeps per-file offsets in `state.json`, reports malformed or oversized input as `adapter.unsupported`, and deletes consumed files after they go quiet.
- Python 3.9 standard library only (P1 §2), `python3 -I`.

## Phases

1. **P2a (Codex lane K): the hook program, the collector adapter and the hub acceptance**, with tests on synthetic hook JSON, including adversarial content in every field that must never be copied. Nothing is installed.
2. **P2b (after the Holo store change merges): the page.** The feed listens for the new kinds; the store builds edges (`delegate` from sub-agents, `message` from hand-offs), the awaiting-approval state and tool activity; Holo Space draws real agent-to-agent trails; the "Links" switch appears only when edges exist.
3. **P2c (owner): the first install**, Claude on the Alpha: the lead deploys the reviewed collector and hub, then shows the owner the exact `~/.claude/settings.json` hook block and the hook file path; the owner approves, and the lead or owner adds it. Then one harness or machine at a time (Codex, agy, other machines), each with its own small adapter pass and approval.
