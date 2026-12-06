# Part 3 · Provider accounts and usage panel (investigation)

**Status:** research only, for owner approval. Nothing has been built.
**Date:** 2026-12-06.
**Labels:** [V] verified on the Alpha today with read-only commands (email addresses masked, never recorded); [A] assumed; [I] inferred. Capability classes are the same as in the main report.

## What you asked for

**One single panel** showing every provider account the lab's harnesses are signed into:
- **Claude** (Claude Code);
- **ChatGPT** (Codex);
- **Google** (agy).

For each account it shows the account, plan and **usage/limits**. The panel also shows **context-window usage for each session**.

## 1. What each provider exposes

| Provider | Account and plan | Usage and limits | Cost of reading | Class |
|---|---|---|---|---|
| **Claude** (Claude Code 2.1.336) | `claude auth status --json` [V]: `loggedIn`, `authMethod`, `apiProvider`, `email`, `orgName`, `subscriptionType`, `planTier`, `loginExpiresAt` | `claude -p "/usage" --output-format stream-json --no-session-persistence` returns a structured **usage report** [V]. It contains the plan's limit meters in the server's own rows, each with `kind`, `group`, `percent` used, `resets_at`, `severity` and `is_active`. It reports `weekly_all` and `weekly_scoped` percentages, plus an optional `extra_usage` credits block. Documented as `SDKUsageReport`, marked **experimental** [V docs] | `auth status`: none. `/usage`: **zero model tokens, $0, 0 turns** [V]. It does start a short headless session that runs your hooks, so use `--no-session-persistence` to leave no session behind [V flag exists]. | EXTEND |
| **ChatGPT** (Codex 0.169) | `codex login status` [V] says only "Logged in using ChatGPT". Plan type appears in the usage data. The email and plan are available from the Codex app-server `account/read` method [V docs] | **Passive:** each Codex session's rollout log carries `rate_limits` on every token count [V local]: `plan_type`, `primary {used_percent, window_minutes, resets_at}`, `secondary`, `credits {has_credits, unlimited, balance}`, `rate_limit_reached_type`. These are only as fresh as the last Codex turn on that machine. **Fresh read:** app-server `account/rateLimits/read` and `account/usage/read` (daily token buckets) [V docs] | Passive read: none (the collector already reads rollouts). App-server: needs a Codex app-server process (one already runs as the desktop app's "app service"; whether we may connect to it is **untested**) | EXTEND (passive) / EXPERIMENT (app-server) |
| **Google** (agy 1.5.24) | `~/.gemini/google_accounts.json` → `active` holds the signed-in account [V, structure only]. agy's statusline JSON also carries the email (TUI only) [V docs] | `agy usage --json` [V] returns quota groups: **"Gemini Models"** and **"Claude and GPT models"**, each with **Weekly** and **Five Hour** buckets carrying `remaining_fraction` and `reset_time`. It reports remaining weekly and 5-hour percentages per bucket | **Zero tokens, no conversation created** [V: conversation count unchanged before and after] | EXTEND |

**Token totals per harness** (already in the main proposal): Claude from transcript `usage` and OTel; Codex from `token_count` and `token_usage_record`; agy from its headless stream or transcript.

## 2. Context usage for each session

| Harness | Source | Accuracy | Class |
|---|---|---|---|
| Codex | Rollout `token_count`: `last_token_usage` / `model_context_window` [V local] | Direct (undocumented format) | EXTEND |
| Claude Code | Statusline `context_window.used_percentage` (TUI sessions only; since 2.1.336 measured against the auto-compact window) [V docs]. Desktop-app sessions have no statusline, so the figure is **estimated** from the last assistant message's `usage` (input + cache read + cache creation) divided by the model's window. The window size has to be inferred from the model name (for example a 1M variant). Your settings also set `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, which moves the compaction point [V] | Estimate, labelled "≈" | EXTEND [I] |
| Claude Code (exact) | The headless `/context` report (SDK `SDKContextUsage`, with used / free / buffer rows) [V docs]. It only describes the session that runs it, so it **cannot be read for another running session** without resuming it. Not proposed | — | INFEASIBLE without touching the session |
| agy | Statusline `context_window.used_percentage` (TUI only) [V docs]; transcript counters (undocumented) | EXPERIMENT | EXPERIMENT |

## 3. Proposed panel (one panel; design follows your chosen Option D)

- **One card per provider account.** If a machine is signed into a different account, it gets its own card, labelled with that machine.
  - Header: provider, masked account (`u•••@e•••.com`), plan and organisation.
  - A row of usage meters, drawn exactly as the provider reports them: Claude's server rows verbatim; Codex's primary and secondary windows; agy's weekly and 5-hour buckets, per model group. Each meter shows the percent used and a "resets in …" countdown.
  - Colour comes from the provider's own severity where it gives one (Claude). Elsewhere, amber at ≥80% and orange at ≥95%.
  - "As of" time on each card. Codex's passive figures say **"from the last Codex turn on Bravo, 12 min ago"**, never "live".
- **Context column** in the agent cards and inspector: a gauge per session, with "≈" on estimates.
- **Refresh cadence (proposal):** account details every 30 min; usage every 5 min; on demand from a refresh button. The usage commands are cheap but not free (each Claude check starts a short headless session and runs hooks), so never poll faster than about once a minute.
- **Where it runs:** start on the Alpha hub, which is signed in for all three [V]. Adding per-machine accounts later reuses the SSH probe path: `claude auth status`, `codex login status` and `agy usage` run read-only on each host. This is EXTEND, and needs D-A3.
- **Placement:** inside Option D's bottom row, next to "Tokens & Context", with collapsed and expanded states like the mission graph. It gets a full-width card stack on the folded Duo and a side column when unfolded.

## 4. Privacy and safety

- The panel shows **personal account data**: emails, organisation names and plan details. Anyone holding the dashboard key would see it.
  - Proposal: **mask emails by default** and reveal the full account only under the terminal-tier authorization (see Part 2).
  - Never send auth tokens, `auth.json` contents or API keys anywhere. **The collector never reads `~/.codex/auth.json`**, which holds tokens.
- `claude -p "/usage"` runs your hooks. Once the observer hooks from Part 1 exist, the collector must tag its own probe sessions so they don't appear as agent activity.
- Codex app-server access (account email, fresh limits) is an **experiment**. It must never use `account/login/*`, `account/logout` or `account/rateLimitResetCredit/consume`, which would change account state; read-only methods only.

## 5. Experiments (continuing the series)

| # | Experiment | Pass criterion |
|---|---|---|
| E-A1 | `claude -p "/usage" --no-session-persistence` every 5 min for 1 h | No session files left; no model tokens; hooks behave; the report is stable |
| E-A2 | Codex passive `rate_limits` vs a fresh `account/rateLimits/read` via an app-server, run in a scratch setup | Know how stale the passive figures get, and whether connecting to the running app service is supported |
| E-A3 | `agy usage --json` every 5 min for 1 h | No conversations created; no quota consumed |
| E-A4 | Claude context estimate vs the statusline in one CLI session (same as E11 in the main report) | Error within a few % |
| E-A5 | Run the same three account commands over SSH on Bravo, Charlie, Delta and Echo | Shows whether any machine uses a different account |

## 6. Decisions for you

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D-A1 | Email display | masked by default; full; full only under terminal-tier authorization | **Masked, with reveal under terminal authorization** |
| D-A2 | Codex fresh limits | passive rollout only; also query the app-server (after E-A2) | **Passive first** |
| D-A3 | Scope | hub accounts only; every machine's accounts | **Hub first**, every machine after E-A5 |
| D-A4 | Refresh cadence | 5 min usage / 30 min account; or your numbers | 5 / 30 |
| D-A5 | Panel placement within Option D | bottom row card; header strip summary + drawer; both | **Both**: a header chip ("Claude NN% wk") opening the full panel |
