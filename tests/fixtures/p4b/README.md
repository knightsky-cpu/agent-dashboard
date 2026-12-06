# P4b fixtures

Everything here is invented. No file is based on a real reading: the email is
`user@example.com`, the organisation is "Example Org Alpha", plans are
`plan-a` / `tier-1`, and every percentage was picked by hand.

## Command outputs (lane `feed`, used by `tests/test_accounts_feed.py`)

| File | Stands in for | Expected parse |
|---|---|---|
| `claude-auth.json` | `claude auth status --json` | ok: email masked to `u•••@e•••.com`, `orgName` → `has_org: true` |
| `claude-auth-full.json` | every observed auth key, invented values | ok: private identifiers, paths, auth method and provider dropped |
| `claude-auth-malformed.json` | same, wrong types | unsupported |
| `claude-auth-garbage.txt` | same, not JSON | unsupported |
| `claude-usage.jsonl` | `claude -p /usage --output-format stream-json --verbose --no-session-persistence` | ok: the last `assistant.usage_report` wins; `rate_limits.limits` meters include scope labels, and extra usage keeps only `is_enabled` |
| `claude-usage-malformed.jsonl` | same, a row with a text percent | unsupported |
| `claude-usage-no-limits.jsonl` | a report without rate limits | ok: empty meters, `plan_limits: false` |
| `claude-usage-no-report.jsonl` | same, no usage report line | unsupported |
| `agy-usage.json` | `agy usage --json` | ok: `remaining_fraction` → percent used |
| `agy-usage-malformed.json` | same, fraction out of range | unsupported |
| `agy-usage-unknown-group.json` | no known group | unsupported (no known meter) |
| `agy-usage-extra-group.json` | known meters plus an unknown group | ok: unknown group ignored |
| `agy-usage-unknown-window.json` | known meters plus an unknown window | ok: unknown window ignored |

The owner approved E-A1 to E-A5 and the lead ran them on 2026-12-06.
These fixtures match the shapes recorded in LP3, with invented values only:

- Claude: system hook/init lines, the last assistant's top-level `usage_report`
  with `rate_limits.limits` and `rate_limits.extra_usage`, then a result line.
- agy: `command.data.groups`, known group names and bucket `window` values
  `weekly` or `5h`; other group names/windows are skipped.

## Server and store bodies (other lane)

`server-*.json` and `state-*.json` belong to the browser model lane.

`state-*.json` are p4/ops store states (`docs/p4-design.md` §6): `state.sessions`
keyed `<host_id>|<session_id>`, each `{hostId?, host, machine?, harness, sessionId,
usage, usageTs, ...}`, where `usage` is a P1 `token.usage` `data` object
(p1-design §4): cumulative `input_tokens`, newest-turn `last_input_tokens`,
`context_window`, and `rate_limits.{primary,secondary}.{used_percent,
window_minutes, resets_at}` only (no `plan_type`, no `resets_in_seconds`).
`usageTs` is the envelope `ts` in epoch seconds.

| File | What it covers |
|---|---|
| `state-sessions.json` | three dated Codex readings (newest `bravo|s-b1`), a session with no `last_input_tokens` (context hidden), one whose store-mapped `machine` differs from its host id, a Claude session and odd records that must be skipped |
| `state-odd.json` | odd and mistyped records; also an old `state.codex` block that must be ignored |
| `state-empty.json` | no sessions |
