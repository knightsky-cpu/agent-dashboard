# P4b fixtures

Everything here is invented. No file is based on a real reading: the email is
`user@example.com`, the organisation is "Example Org Alpha", plans are
`plan-a` / `tier-1`, and every percentage was picked by hand.

## Command outputs (lane `feed`, used by `tests/test_accounts_feed.py`)

| File | Stands in for | Expected parse |
|---|---|---|
| `claude-auth.json` | `claude auth status --json` | ok: email masked to `u•••@e•••.com`, `orgName` → `has_org: true` |
| `claude-auth-malformed.json` | same, wrong types | unsupported |
| `claude-auth-garbage.txt` | same, not JSON | unsupported |
| `claude-usage.jsonl` | `claude -p /usage --output-format stream-json --no-session-persistence` | ok: the **last** `usage_report` line wins; extra row fields and the `extra_usage` contents are dropped |
| `claude-usage-malformed.jsonl` | same, a row with a text percent | unsupported |
| `claude-usage-no-report.jsonl` | same, no usage report line | unsupported |
| `agy-usage.json` | `agy usage --json` | ok: `remaining_fraction` → percent used |
| `agy-usage-malformed.json` | same, fraction out of range | unsupported |
| `agy-usage-unknown-group.json` | same, an unknown group name | unsupported (fail closed) |

The stream-json usage-report line and the agy JSON layout are **assumed
shapes**. The real formats have not been read (E-A1 and E-A3 are not
approved). Check both parsers against a real, masked sample before the feed
is enabled.

Assumed shapes:

- Claude usage line: `{"type": "usage_report", "limits": [{"kind", "group", "percent", "resets_at", "severity", "is_active"}], "extra_usage": {...} | null}`.
- agy: `{"groups": [{"name": "Gemini Models" | "Claude and GPT models", "buckets": [{"name": "Weekly" | "Five Hour", "remaining_fraction": 0..1, "reset_time"}]}]}`.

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
