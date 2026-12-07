# AI Panel research · accounts, usage and reset times for Claude, ChatGPT (Codex) and agy (lead, 2026-12-07)

For: one Codex research session on the Bravo, started by the lead at the owner's request. The owner wants an "AI Panel" card they can open that lists Claude, ChatGPT (Codex) and agy. For each provider it shows the account that is logged in (so the owner knows which accounts are signed in), the usage, and the reset times. The page already has a place for it, the Accounts panel and its header chip (P4b, `docs/p4b-accounts.md`), but the owner sees no useful data in it. This research is the starting point. It decides nothing; the owner decides, through the lead.

What the lead established on 2026-12-07 (do not repeat it with real accounts):
- On the hub (the Delta), the existing `accounts_feed.py` works for Claude. It returns `status: ok`, an account, and three meters, each with `kind`, `group`, `label`, `percent`, `resets_at`, `severity` and `is_active`.
- agy fails there, because agy is not signed in on that machine. That is an owner action.
- Codex limits are designed to come passively from P1 `token.usage.rate_limits` events (D-A2). The feed reads accounts on the hub only (D-A3), but each machine can be signed in to different accounts.

## Questions

1. **Why the owner sees no useful data today.** Trace `/accounts.json` from `accounts_feed.py` through `live.py`, and through `accounts-model.js`, `accounts-panel.js`, `accounts-slot.js` and the header chip, to what the page renders. Explain, with `file:line`, what the page shows for each provider in each state: ok, error, unsupported, not signed in, and disabled.
2. **What each provider exposes, from documentation and `--help` only, never from real account data:**
   - **Claude:** `claude auth status --json`, `/usage`, and the status-line JSON (any rate-limit fields with their reset times).
   - **Codex (ChatGPT):** any login-status command (`codex login status` or similar), and the `rate_limits` in Codex's own session events (primary and secondary windows, percent, reset time). Is there any usage command that consumes no tokens?
   - **agy:** `agy usage --json` (groups, windows, reset times) and any account or whoami command.
   - For each: the field names, which fields identify the account (to be masked), the plan or tier, and every reset-time field and its unit. Note whether the command costs tokens or creates a conversation. E-A1 to E-A5 found that the Claude and agy commands above do not; say what is known for Codex.
3. **Can the hooks supply any of it?** Answer plainly for each provider. The hooks carry metadata about tools, turns and sub-agents; do any hook payloads or the Claude status line carry usage or limits?
4. **Per machine.** Accounts differ per machine. Compare two designs:
   - each machine's collector runs the fixed account commands on a slow schedule (with masking at the source) and sends an `accounts.reading` event;
   - the hub runs them for itself only, as today.
   Cover privacy (masked identity, never raw output), cost, failure states, and the existing collector contract (`docs/p1-design.md`).
5. **The panel.** Propose what the AI Panel card shows: for each provider, and for each machine where it differs, the masked account and plan, every meter with its percentage and a reset countdown, the reading's age, and the not-signed-in and error states. Fit it to the existing P4b panel and chip. Note what changes in the existing design.

## Output

Write `.tmp/research-ai-panel/report.md` in your clone:
1. today's state;
2. a table of sources per provider;
3. hooks;
4. the per-machine design options;
5. the proposed panel;
6. risks and owner decisions;
7. sources.

Cite code by `file:line` with a short exact snippet, and docs by URL with a short quote of 25 words or fewer. Mark anything you cannot confirm as unconfirmed.

## Rules

- AGENTS.md applies. This is a research session: change nothing tracked and run no git command that writes.
- Web access only through Codex's built-in web search, for public documentation (owner, 2026-12-07).
- **Never run an account command** (`claude auth`, `claude -p`, `codex login`, `agy usage` or similar). Read `--help` output and documentation only. Never read `~/.claude`, `~/.codex`, `~/.gemini`, `~/.lab-collector`, `lab-network/` or any key.
- Nothing personal in the report: invented names only.
