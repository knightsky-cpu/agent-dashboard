# P4 lane P · pass LP3: align the accounts feed with the real command output

For: the Codex builder of lane P. Branch `p4/lane-p`, worktree `.worktrees/lane-p`, base `8b306f6` (LP2 committed). `AGENTS.md` and `docs/briefs/p4-lane-p.md` apply, with this change to the file list: in LP3 you may change `skill/scripts/live.py` only for item 5 below.

The owner approved experiments E-A1 to E-A5, and the lead ran them on 2026-12-06. The commands are safe: no model tokens, no cost, no conversation created, and hooks exit 0. But the feed's parsers were written against guessed output, and the real output differs. This pass makes the feed read the real shapes and then switches it on. All fixtures stay invented: the shapes below are real, every value in a fixture is made up.

## Real output (from the experiments; values invented here)

1. **`claude -p /usage --output-format stream-json --verbose --no-session-persistence`**, with stdin from `/dev/null`.
   - Without `--verbose`, `stream-json` exits 1 ("requires --verbose"). Add `--verbose` to `CLAUDE_USAGE_ARGV`.
   - The output is JSON lines. Before the report come `system` lines (`hook_started`, `hook_response`, `init`), which are ignored. The report is on the line with `"type": "assistant"`, in its top-level `usage_report`:
     ```
     {"type": "assistant", "message": {...}, "usage_report": {
        "session": {"total_cost_usd": 0, ...},
        "rate_limits": {
          "limits": [
            {"kind": "weekly_all", "group": "weekly", "scope": null, "severity": "critical",
             "percent": 42, "resets_at": "2026-12-10T16:00:00+00:00", "is_active": true},
            {"kind": "weekly_scoped", "group": "weekly", "scope": {"model": {"display_name": "Model-B"}, "surface": null},
             "severity": "normal", "percent": 0, "resets_at": "2026-12-10T16:00:00+00:00", "is_active": false}],
          "extra_usage": {"is_enabled": false, "currency": "USD", "monthly_limit": 0, "used_credits": 0, "utilization": 0}}}}
     ```
     A final `"type": "result"` line follows.
   - Another account on the lab may report **no plan limits at all** (a cost-billed login): there `usage_report` has no `rate_limits`, or `limits` is empty. That is a valid result, not a failure.
2. **`claude auth status --json`** has these top-level keys: `loggedIn`, `authMethod`, `apiProvider`, `analyticsDisabled`, `projectsDirectory`, `configDirectory`, `loginExpiresAt`, `consoleProfileSignInOffered`, `email`, `orgId`, `orgName`, `subscriptionType`, `storedClaudeAiLogin`, `planTier`, `storedLoginOrganizationUuid`.
3. **`agy usage --json`**:
   ```
   {"conversation_id": "", "status": "SUCCESS", "response": "", "duration_seconds": 0, "num_turns": 0,
    "usage": {"input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0, "cache_read_tokens": 0, "total_tokens": 0},
    "command": {"name": "usage", "data": {"description": "...", "groups": [
      {"name": "Gemini Models", "description": "...", "buckets": [
        {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "description": "...", "window": "weekly", "remaining_fraction": 0.95, "reset_time": "2026-12-12T22:52:19Z"},
        {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "description": "...", "window": "5h", "remaining_fraction": 0.98, "reset_time": "2026-12-06T18:52:19Z"}]},
      {"name": "Claude and GPT models", "description": "...", "buckets": [
        {"id": "3p-weekly", ...}, {"id": "3p-5h", ...}]}]}}}
   ```

## Steps (each RED, then GREEN)

1. **Claude usage parser.** Read the `usage_report` of the last `assistant` line. Each limit row gives a meter: `kind`, `group`, a label (the scope's `model.display_name` when present, otherwise none), `percent` 0–100, `resets_at` (ISO with a `+00:00` offset), `severity`, `is_active`. `extra_usage` gives only `is_enabled` (a bool); its money fields never leave the parser. A report without `rate_limits`, or with empty `limits`, gives `{"status": "ok", "meters": [], "plan_limits": false}`; a report with limits gives `"plan_limits": true`. A missing report, or any row of the wrong type, fails closed as today. Fixtures: a real-shaped stream (hook lines, init, assistant, result), the no-limits variant, and the existing malformed cases rewritten to the real shape.
2. **Claude account parser.** Keep the current output. Add a fixture with every real key listed above, and a test that none of `orgId`, `storedLoginOrganizationUuid`, `projectsDirectory`, `configDirectory`, `authMethod`, `apiProvider` or the raw email appears anywhere in the parsed result or in the `/accounts.json` body.
3. **agy parser.** Read `command.data.groups`. Accept a group only by its known `name`, and a bucket only by its known `window` (`weekly`, `5h`); the meter's kind is the window. Unknown groups or windows are skipped rather than failing the whole parse, but a parse with no known meter at all fails closed. Fixtures: real-shaped, an unknown extra group, an unknown window, and malformed.
4. **Panel and model.** Update `accounts-model.js` and `accounts-panel.js`, and their tests, for the new meter fields: the scoped Claude meter shows its model label, and `plan_limits: false` shows "No plan limits reported" instead of meters.
5. **A fixed working folder, and the feed switched on.**
   - Commands run with `cwd` set to a dedicated folder, so that Claude never leaves a project folder per run (on Linux, each new working folder leaves an empty one behind). `Feed` takes it as an argument; the runner creates it with mode 0700 if it is missing. Test with a temp folder.
   - In `live.py`, construct `ACCOUNTS` with `enabled=True` and `cwd=<the dashboard folder>/.state/accounts`. The dashboard folder is known only at start-up in `main()`, so build or configure the feed there, and keep the module-level `ACCOUNTS` disabled until then, so that importing `live` (as every test does) never starts a thread or a command. Test with fake handlers and a fake runner: no command runs at import, and after configuration the runner is called only with the fixed argv lists and that cwd.
   - Keep the existing cadence (usage every 5 min, account every 30 min, 60 s refresh floor), the 1 MiB cap and fail-closed parsing.
6. **Docs.** Update `docs/p4b-accounts.md`: the experiments were approved and run (no figures, no account details), the real shapes above, the fixed cwd, and the feed's new default. Remove the "not approved" statements.

## Not in this pass

Accounts on other machines (the panel stays hub-only), any Codex command (Codex limits stay passive, from P1 `token.usage`), and hiding the poll's sessions from Agent Activity (that needs P2 hooks).

Report to `.tmp/lane-p/report-lp3.md`. Verification as in `docs/briefs/p4-lane-p.md`.
