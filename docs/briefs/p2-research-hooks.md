# P2 research · real-time events from Codex and agy (lead, 2026-12-07)

For: two Codex research sessions on the Bravo, started by the lead at the owner's request ("start codex sessions on the bravo to start researching the codex hooks and agy hooks we need so that we have real time events for the codex and agy agents"). `AGENTS.md` applies. This is research, not a build pass: write no production code and change no tracked file. Your outputs are a report and experiment scripts under `.tmp/research/<topic>/` in your clone.

## Goal

P2 already gives the dashboard live, metadata-only events from Claude through a user-level hook (`docs/p2-design.md`; the hook program is `skill/scripts/lab_hook.py` on branch `p2/hooks`, and its rules are in `docs/briefs/p2-lane-k.md`). The owner wants the same for the Codex and agy agents in the lab. Find the most reliable way each harness can report these, with the smallest footprint:
- tool start and end;
- sub-agent start and stop;
- waiting for approval;
- turn end, with ok or failed;
- compaction;
- the session and process identity the hub needs to join events to an agent (a session id, plus a pid or parent pid).

Topic **codex**: the Codex CLI as installed on this machine (`codex --version`).
Topic **agy**: the agy (Antigravity) CLI as installed on this machine (`agy --version`).

## Rules that make it safe

- **Metadata only, as in P2.** Find out which fields carry content (prompts, commands, file text, tool output, messages). The design must never copy them. The report lists every payload field with its type and says whether it is content, an identifier, or safe metadata.
- **Never read the owner's real configuration, sessions or logs**: `~/.codex`, `~/.gemini`, any antigravity data or log folder, `~/.claude`, shell history, keys. Learn from `--help`, the installed package files (the binaries and their bundled docs or schemas, not user data), the official documentation (you have live web search) and the harness's public source if it exists. Name every source in the report.
- **Never change the real setup.** No edit to any harness config, no install, no hook trust granted in the real config, no new service.
- **Experiments are lead-run.** Your sandbox has no network, so you cannot start a real Codex or agy session. Write experiment scripts instead, for the lead to run outside the sandbox:
  - Each script starts one throwaway session. For Codex, use `codex exec` with `-c` overrides, the `--dangerously-bypass-hook-trust` flag only for that invocation, and a working directory of its own scratch folder. For agy, use `agy --print` with `--settings` (session-only, never saved) or `--output-format stream-json`.
  - The prompt is harmless and synthetic, for example "list the files in this folder, then create a.txt containing hello".
  - Hooks point at a capture script that records only each payload's field names, value types and lengths into `.tmp/research/<topic>/capture/`. It records a value only for fields that are clearly an event name or kind. It never records content, ids, paths or text.
  - Each script states exactly what it runs, prints where its capture went, and cleans up any process it starts.
  - Also cover the case where hooks do not exist or are weak: the structured output stream (`codex exec --json`, `agy --output-format stream-json`), the harness's own session files (document their location and format only from public sources; never read the real ones), and process sampling as a last resort.
- Do not touch the owner's running agents. Do not signal any process you did not start.
- Use no git command that writes. Nothing personal goes in the report: no usernames, hostnames, home paths, account details or ids.

## The report (`.tmp/research/<topic>/report.md`)

1. **Version and sources.** The version studied, and every doc, file and URL used.
2. **Mechanisms.**
   - Each way to get events: hooks, notify commands, the JSON stream, session files, an ACP or app-server protocol, process sampling.
   - For each one: what fires and when, whether it is synchronous or asynchronous, whether it can block or alter the agent, timeouts, where it is configured (user-level or project-level), trust or approval requirements, and failure behaviour.
3. **Payloads.** The fields of each event, typed and classified (content, identifier or safe), mapped to the P2 kinds in `docs/p2-design.md`. Mark each mapping as one you confirmed in a capture, or one you inferred from docs.
4. **Identity.** How to join an event to the process the probe sees (pid, parent pid, session id), and how sub-agents appear.
5. **Recommendation.** The mechanism to use, the exact user-level configuration it needs (shown, not applied), the risks, and what the collector adapter would do. Also: what cannot be had, and the honest fallback.
6. **Experiments.** Each script, what it proves, and its expected output. Leave room for the lead to paste the results.
7. **Open questions** for the owner.

Finish with the report path and a short summary as your final message.
