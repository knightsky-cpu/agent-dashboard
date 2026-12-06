# Lab Operations Center: investigation and proposal

**Status:** proposal for owner approval. Nothing in it has been built.
**Date:** 2026-12-06 (the investigation and its verification pass ran the same day).
**Scope:** grow the existing agent dashboard into a real-time agent-orchestration and lab-infrastructure observability platform.
**Companion:** the layout workshop in [`workshop/index.html`](workshop/index.html), with four layout options in the approved theme and animated with labelled sample data (section 9.2).

**Other parts of this proposal:**
- Part 2 · Terminal integration (kept private, not in this repository): terminal design, iPhone and Duo usability, decisions D28–D59.
- [Part 3 · Provider accounts and usage panel](accounts-and-usage-panel.md).
- [Part 4 · Forward plan: order of work and open decisions](forward-plan.md).
- The workshop's round 2, the mission-graph variants, at [`workshop/mission-graph.html`](workshop/mission-graph.html).

**Your decisions so far** (recorded in Parts 2 and 3):
- Option D, with a combined Tree | Ring mission-graph bottom panel.
- Arcane Shell, shell only.
- A terminal agent on every machine, plus the Alpha SSH fallback.
- Terminals separate from the probes.
- A Remote Control session picker.
- One accounts and usage panel.
- iPhone Duo support.
- The server moves to the Delta once final, then the Swift app points at the Delta.

**Method.** I read every source file of the existing dashboard. I ran read-only checks on harness files, CLIs and OS interfaces, reading schemas and key names only, never conversation content. Three research passes covered harness documentation, OS/GPU telemetry and visualization libraries, using primary sources. Five independent reviewers then tried to refute the draft (code claims, harness claims, OS and visualization claims, completeness against your brief, and integrity). Their corrections are folded in.

**Labels used in this report:**
- **[V]** verified, against a cited document, the source code or a read-only check here.
- **[A]** assumed: plausible but unchecked.
- **[I]** inferred: a heuristic or a judgment.

**Capability classes (your five):**

| Class | Meaning |
|---|---|
| SUPPORTED | already supported |
| EXTEND | achievable by extending what exists |
| NEW | requires new infrastructure |
| EXPERIMENT | requires experimental validation |
| INFEASIBLE | currently inaccessible or impractical |

### What changed on disk during this investigation

1. **Echo, which you asked for.** It was added as a fifth machine to `~/agent-dashboard/lab-network/dashboard.json`, with `host: echo`, an empty role and no agent records. The backup is `dashboard.json.bak-2026-12-06`.
   - **The live server** re-reads that file every cycle (`live.py:41–53`, `snapshot.py:67–75`). Its next refresh returned readings for all five machines, Echo included [V, `/live.json`]. I checked how it renders in a key-free rendering of that data, not on the live page itself [V, headless screenshot].
   - **The probe found** two agent process groups on Echo [V]:
     - a Claude process whose session register says *idle*;
     - a Codex process labelled "app service" because it runs from the home folder [I].

     A process existing does not mean an agent is working.
   - **The published hourly page does not show Echo** (see L13).
   - **The scheduled-task prompt** still mentions only the Bravo and Charlie. It would still work, because the SSH calls happen inside `snapshot.py`.
2. **This proposal folder,** `~/agent-dashboard/proposal-2026-12-06/`. It holds this report and the disposable workshop prototypes. It is new, touches nothing else, and can be deleted whole.

No source code (the skill's scripts or template) was changed.

### Glossary

| Term | Meaning |
|---|---|
| Agentless | No monitoring software is installed on the machine; it is read from outside, here over SSH. |
| Collector | A small long-running program on each machine that samples readings and gathers events. |
| Spool | A local append-only file of events waiting to be collected. |
| Hub | The one central service that stores events and serves the dashboard. |
| Hook | A small command a harness runs at a moment such as "before a tool call", given details of that moment. |
| OTel | OpenTelemetry, a standard format for metrics, logs and traces that some harnesses can export. |
| SSE | Server-Sent Events, a one-way live feed from server to browser that resumes after a drop. |
| Rollout | Codex's own per-session log file. |
| Session register | Claude Code's small file per running session, `~/.claude/sessions/<pid>.json`. |
| Statusline | The status bar of a harness's terminal (TUI) version, which gets a JSON snapshot of the session. |
| Provenance | How we know something: observed, declared, reported or inferred (section 7.3). |
| p99 | The value that 99 of 100 cases stay under. |
| PSI | Linux "pressure stall information": how often work waits for CPU, memory or IO. |
| RAPL | Intel/AMD CPU energy counters; root-only on Linux. |
| eBPF | A Linux kernel tracing feature; needs elevated rights. |
| NVML | NVIDIA's GPU management library. |
| fdinfo | Per-process GPU usage that Linux GPU drivers publish under `/proc`. |
| GTT | The part of system RAM an AMD integrated GPU uses as graphics memory. |
| IOReport / SMC | Private Apple interfaces for power, frequency and temperature. |
| ControlMaster | SSH connection sharing: one connection reused for many commands. |
| WAL | SQLite's write-ahead log mode, safe for one writer and many readers. |
| rAF | `requestAnimationFrame`, the browser's per-frame drawing callback. |
| DPR | Device pixel ratio: how many physical pixels sit in one CSS pixel. |
| ACP | Agent Client Protocol, a JSON-RPC protocol for driving an agent from an editor. |

---

## 1. Executive summary

1. **"agent-dashboard" is two folders, and neither is under version control [V].**
   - `~/agent-dashboard/` holds the data: `lab-network/dashboard.json`, `metrics.json`, the built page, the key, run files, backups and the SSH connection-sharing sockets in `.s/`.
   - The code lives in the **`agent-dashboard` skill** at `~/.claude/skills/agent-dashboard/`. It is about 2,000 lines of standard-library Python, one vanilla-JS HTML template and a bash wrapper.
   - Putting both under git comes before any rebuild.
2. **What exists is a sound, honest, low-overhead foundation.** It already does four things:
   - agentless probes of every machine every 15 s (CPU per core, GPU, memory, swap, disk, network, and agent process trees with tree-wide CPU and memory);
   - process presence for all three harnesses;
   - working/idle state read from Claude's session register, and *estimated* by heuristics for Codex and agy [I];
   - a keyed live server reachable on the LAN and the tailnet, with a phone link.

(measurement omitted)
3. **It lacks an event spine.**
   - Everything is a 15-second poll of current state. There is no event log, history or replay, and no tool, file or test events.
   - There are no delegation or message edges, and no push.
   - Agents come from `dashboard.json`: the *records* kept from coordinators' reports. They are joined to processes by name-prefix matching.
   - A record is a report, not evidence that an agent is running.
4. **Two things are not working as everyone may believe:**
   - **The hourly published snapshot has not run since an earlier date [V].** `metrics.json` and `lab-network.html` date from then, and no scheduled task is registered in the app today [V, scheduled-tasks list], although the task's definition file still exists.
   - **Every SSH alias (bravo, charlie, delta, echo) points at a (network detail omitted), not a Tailscale one [V].** Readings are SSH-encrypted but stop working away from home, and this is not yet the Tailscale transport your brief asks for.
5. **The harnesses document far more signal than the dashboard reads [V docs]:**

   | Harness | What it documents |
   |---|---|
   | Claude Code | 34 hook events: subagents, compaction, permission requests, worktrees, tasks. Also OTel metrics, logs and beta traces. |
   | Codex 0.169 | Hooks: the feature switch is on, but no hooks are configured on any harness today [V]. OTel. A rich rollout log [V local] with turns, token counts with context-window size, compactions and inter-agent records. |
   | agy 1.5.24 | 6 documented hook events and a headless stream. No native OTel, and no hooks for compaction, approvals or session end. **Its `PreToolUse` hook fails closed in 1.5.24** (a hook failure blocks the tool); fixed in 1.5.25 [V changelog]. |

   Most of your agent signals are therefore *documented as available*. They are **untested here** (experiments E1–E3), and every hook install is your decision (D6).
6. **Correlation is achievable, with one new convention.**
   - Process identity can be made robust against PID reuse with `(machine, boot, pid, process start time)`.
   - The data that links a harness session to a process is already read for Claude (the session register) and Codex (the open rollout file) [V]. Session IDs just aren't extracted yet.
   - The weak link is the logical agent ("Builder 103"), which is guessed from labels today. The fix: coordinators launch lanes with four environment variables (`LAB_AGENT_ID`, `LAB_ROLE`, `LAB_TASK_ID`, `LAB_PARENT_AGENT`), which observer hooks are expected to inherit. That is documented for Claude, untested for Codex, agy and tmux (E5). It changes your Continuity lane-launch procedure (D7). Running lanes are never restarted for it.
7. **Recommended path: evolve, don't rewrite.**
   - Keep the probe, the live server, the classic page and the published snapshot working throughout.
   - Beside them, add a per-machine collector with an event spool, a hub event store with a live SSE feed, and a new "ops center" front end.
   - Defer a Rust daemon, eBPF and 3D until measurements show they earn their cost.
   - The roadmap has seven reversible phases (section 14).
8. **An honesty gap exists today.** The live page shows a **Codex lane as "busy" whenever its process exists but no activity can be measured** (`template.html:282`). It shows a missing Codex process as "idle" (`:280`). It promotes agy and Codex from idle to "busy" when their process tree uses ≥5% CPU (`probe.py:377`). Where nothing can be measured, it shows the *reported* record status unmarked.
   - The Codex rule was deliberate: lanes run one turn at a time.
   - I propose keeping these rules but marking them "≈" (inferred) rather than removing them (D13).
9. **Decisions needing your approval** are in section 15. The largest:
   - git, and where the code lives;
   - whether observer hooks may be installed;
   - the env-var identity convention;
   - content capture and privacy;
   - installing a resident collector;
   - Tailscale transport;
   - the front-end stack;
   - and, from the workshop, the layout.

---

## 2. Existing architecture assessment

### 2.1 Components and data flow (as built)

```
dashboard.json  (5 machines with ssh aliases; 43 agent records kept from coordinators' reports)
      │
      ▼
snapshot.collect()  ── one thread per machine ──►  probe.py
      │                     local:  python3 -I probe.py
      │                     remote: ssh -o BatchMode=yes <alias> python3 -I -  < probe.py
      │                             (ControlMaster sockets in ~/agent-dashboard/.s/, aliases resolve to (network detail omitted))
      ▼
in-memory payload (live)            metrics.json (written only by snapshot.py, i.e. the hourly task; last an earlier date)
      │                                   │
      │                                   └─► build.py ─► lab-network.html ─► private Artifact (hourly 07–21; task not registered now)
      ▼
live.py  (ThreadingHTTPServer; re-collect every 15 s)
   /            page (template rendered with live data)
   /live.json   machines + metrics            ◄── browser polls every 15 s
   /chat.json   read-only feed of one Claude transcript (chat.py)
   /phone.json  phone link (answers 127.0.0.1 only)
```

| File | Lines | Role | Key refs |
|---|---|---|---|
| `scripts/probe.py` | 650 | Read-only probe of one machine | metrics `:46–70`; live CPU sampling `:121–134`; process grouping `:300–386`; activity heuristics `:174–263`; GPU `:488–542`; detail `:557–629` |
| `scripts/snapshot.py` | 93 | Runs the probe on every machine in parallel and validates the result | ssh with ControlMaster `:24–32`; `sane()` `:52–64`; `collect()` `:67–75` |
| `scripts/live.py` | 199 | Live server | refresh `:41–63`; key `:66–80`; Tailscale IP `:94–104`; host allow-list and key check `:110–124`; bind `:185` |
| `scripts/build.py` | 64 | Renders the template; drops `chat` from the published page | safe JSON embedding `:31`; chat removal `:46` |
| `scripts/chat.py` | 138 | Human-facing conversation feed from a transcript tail | filters `:39–47`; parse `:67–138` |
| `assets/template.html` | 594 | The whole UI: CSS, SVG circuit traces, vanilla JS rendering, polling | process matching `:262–273`; `liveStatus` `:278–286`; full re-render `:335–370`; backbone `:485–509`; polling `:576–591` |
| `scripts/agent-dash` | 114 | Starts, stops and reports on the live server from a terminal | — |
| `new_dashboard.py`, `add_live_server.py` | 97 + 64 | Scaffolding | — |
| `SKILL.md`, `improvement-plan.md` | — | Rules, the approved look, and a four-phase plan **on hold until you finish your current project** | — |

**Technology:**
- Python 3 standard library, run with `-I`.
- Vanilla JS with string-built `innerHTML`, escaped by `esc()`.
- Inline SVG traces with one CSS dash animation on the trunks.
- Google Fonts, plus the QR library from cdnjs pinned with SRI (`template.html:5–6`, `:528`).
- No build step, nothing to install, no tests.

### 2.2 Telemetry collection today

- **Agentless pull over SSH.** The probe's source is piped to `python3 -I -` on each machine (`snapshot.py:32`). Nothing is installed; while the live server is up, there is a short read-only run every 15 s per machine, plus resident SSH connection-sharing processes on the Alpha.
- **CPU (live).** Each process's CPU time is read twice, 1.5 s apart (`probe.py:121–134`): from `/proc/PID/stat` on Linux and `ps` cumulative time on macOS. Per-core ticks come from `/proc/stat` and Mach `host_processor_info` (`:397–432`).
- **Memory.**
  - Linux: `MemTotal − MemAvailable`.
  - macOS: runs `memory_pressure` (`:50`), whose man page documents it as a tool to *apply or simulate* pressure. With no arguments it prints a status line; that behaviour was observed here and is not documented.
  - The same free percentage is available read-only from `sysctl kern.memorystatus_level` [V local: both returned 66%]. A switch would keep today's numbers (L8, D-item in P0).
- **GPU.** amdgpu sysfs (busy %, VRAM, GTT, hwmon), Intel clock only, `nvidia-smi` CSV, and Apple `ioreg IOAccelerator` (`:488–542`).
- **Agents.** Processes whose `comm` is `claude`, `codex` or `agy`, grouped under their topmost agent ancestor, with tree-wide CPU and RSS summed (`:300–356`). Processes reparented to init are not counted (`:20`).
  - **Labels**, tried in order:
    1. the Claude session register name (`:275–291`);
    2. the tmux session name, via the pane-PID ancestor lookup (`:330–334`);
    3. the working folder's name.
  - **Activity:**

    | Harness | Rule | How we know |
    |---|---|---|
    | Claude | session register `status` (busy / waiting / idle) | File: an undocumented register, read directly, not a heuristic |
    | agy | ≥5 log lines in 3 min (the last 64 KB of its log is read; only line timestamps are parsed) | Heuristic [I] |
    | Codex | rollout file modified within 3 min | Heuristic [I] |
    | agy or Codex whose log signal says idle | promoted to busy if process-tree CPU ≥5% (`:377`) | Heuristic [I] |

- **What the probe reads and never prints.** It never reads conversation text or command-line arguments (only `comm`). It does read working-folder and open-file paths locally, to choose labels and find logs, but never outputs full paths or user names, and it never signals a process (`probe.py:11–13`).
(measurement omitted)
  - On macOS each run starts `ps` ×3, `lsof` ×2, `netstat` ×2, about 8 `sysctl`, `memory_pressure`, `vm_stat`, `ioreg` and `tmux`.
  - On Linux it is `ps` ×1 plus `/proc` reads.
  - The Linux machines' cost has not been measured [A: likely lower].

### 2.3 How agents are discovered and identified today

Agents are **declared in records, not discovered**:
- `dashboard.json` is maintained from the coordinators' reports, partly by hand and partly by the hourly refresh task when it runs. That task edits status, title and description only when a report plainly says so [V, task prompt].
- The live page joins records to processes in the browser by **normalised label prefix**: the first matching record claims the process (`template.html:262–273`).
- Unclaimed processes go to a dashed **"Not in records"** node, which doubles as a leftover-process check.

**Consequences:**
- Identity depends on label conventions (tmux and Claude session names).
- There are no relationships. `kind` (coord, plan, build, verify…) is a role tag, not an edge.
- Delegation, messages and review flow are not represented.
- A record's status shows unmarked wherever nothing can be measured.

### 2.4 Event ingestion and distribution

There is none in the event sense:
- `live.py` re-runs the full probe on every machine every 15 s and swaps one in-memory JSON blob (`:41–63`).
- The browser polls `/live.json` and re-renders the page (`template.html:370`, `:576–591`).
- There are no sequence numbers, deltas, persistence or history.

### 2.5 Visualization today

- Machine hubs and agent cards on SVG circuit traces (`drawCluster`, `drawBackbone`, `:439–511`).
- Live status badges, a process line, a pop-out card, and a per-machine Details panel (per-core bars, temperatures, GPU, memory breakdown, swap, disk, network, uptime).
- Motion is deliberately cheap: one CSS dash animation on the trunks, paused when the page is hidden and stopped under reduced motion (`:145–152`, `:516`).
- **The 2×2 layout is special-cased for exactly 4 machines (`:157`).** With Echo there are 5, which falls back to the generic three columns. Delta and Echo now sit in a second row below the long Bravo column. The backbone draws correctly [V, screenshot], but the approved look changed (D14).

### 2.6 Persistence

| What | Where | Notes |
|---|---|---|
| Agent records | `dashboard.json` | Hand- and task-edited |
| Last snapshot | `metrics.json` | Written only by `snapshot.py`, i.e. the hourly task, not by the live server |
| Access key | `.live-key` | Mode 600 |
| History | — | None |

### 2.7 Limitations and technical debt

| # | Issue | Where | Impact |
|---|---|---|---|
| L1 | No version control for code or data | both folders | No diff, no rollback |
| L2 | Inference shown as observation: Codex busy/idle without measurement; the CPU heuristic; record status shown unmarked when nothing is measured | `template.html:280–286`, `probe.py:377` | Against the "no fabricated activity" rule |
| L3 | Identity by label prefix: the first match wins, and collisions are silent | `template.html:262–273` | Wrong joins go undetected |
| L4 | A 15 s full-state poll re-forks Python and system tools on every machine | `snapshot.py`, `probe.py` | 1 Hz readings and short events are out of reach |
| L5 | No history, events or replay | — | No timelines, sparklines or playback |
| L6 | Whole-section re-render via `innerHTML` on every poll | `template.html:370` | Fine for 43 cards; not for live feeds and graphs |
| L7 | Relies on undocumented harness formats (Claude register, Codex rollout path and mtime, agy log timestamps) | `probe.py:182–189`, `:275` | Breaks silently on upgrades |
| L8 | macOS memory read via `memory_pressure` | `probe.py:50` | Minor. `kern.memorystatus_level` gives the same figure read-only |
| L9 | External font and CDN fetches | `template.html:5–6`, `:528` | Leaks page-open events off the tailnet; breaks offline |
| L10 | Key in the URL query; `--lan` binds `0.0.0.0` with plain HTTP on the home LAN | `live.py:117–124`, `:185` | The key can be sniffed on the LAN and is kept in browser history. Tailnet traffic is WireGuard-encrypted; LAN traffic is not |
| L11 | Occasional `ConnectionResetError` tracebacks in `live.log` (2 in 35 h) | `.run/live.log` | Noise only |
| L12 | No tests | — | Fragile parsing across OS versions |
| **L13** | **Hourly published snapshot not running since an earlier date; no registered scheduled task** | `~/.claude/scheduled-tasks/lab-network-dashboard-refresh/` (definition only) | The published page is two days stale and lacks Delta and Echo |
| **L14** | **SSH aliases resolve to (network detail omitted)** | `(network detail omitted)` | Readings stop away from home; not over Tailscale |

### 2.8 Reuse, extend or replace

| Component | Verdict |
|---|---|
| `probe.py` readers (metrics, GPU, detail) | **Reuse**: correct and dependency-free; they become the collector's sampler. |
| Process grouping and harness activity | **Extend**: add process start time and boot identity, extract session IDs, mark heuristics "≈". |
| SSH transport with ControlMaster | **Reuse** in Phase 1, over tailnet names (D19) and a restricted key (D18). |
| `live.py` | **Extend** into the hub: event store, SSE and history routes. Keep the key, host check and routes. |
| `template.html` classic page and the published artifact | **Keep unchanged** as the Classic view. |
| `chat.py` | Reuse (opt-in). |
| `dashboard.json` records | **Keep** as the *reported* layer (intent, task titles). Overlay observed data on it; never overwrite it. |
| Rendering for the new views | **New** front end (section 9), beside the classic page. |

---

## 3. Current capability inventory

| Capability | Class | Evidence |
|---|---|---|
| Per-machine CPU (live, per core), load, memory, swap, disk, network rate, uptime | SUPPORTED | `probe.py:397–629` |
| GPU use and memory: Apple, AMD with GTT, NVIDIA; Intel clock only | SUPPORTED | `probe.py:488–542` |
| CPU temperature (Linux k10temp/coretemp) | SUPPORTED | `probe.py:545–554` |
| Agent processes by harness, tree-wide CPU/RSS, uptime | SUPPORTED | `probe.py:300–386` |
| Claude session state | SUPPORTED (undocumented source) | `probe.py:275–291` |
| agy and Codex "busy" | SUPPORTED as a heuristic [I] | `probe.py:241–263`, `:377` |
| Agent roster, roles, task titles | SUPPORTED as *reported* | `dashboard.json` |
| Leftover or unknown agent processes | SUPPORTED | "Not in records" node |
| Expandable machine panels | SUPPORTED | Details panel |
| Expandable agent panels | SUPPORTED (basic) → EXTEND | Pop-out card |
| Live view (15 s) with a phone link (LAN and tailnet) | SUPPORTED | `live.py` |
| Hourly published snapshot | SUPPORTED in code, **not running** (L13) | task folder exists, not registered |
| Read-only conversation feed | SUPPORTED (opt-in) | `chat.py` |
| History, events, timelines, replay, relationships, tool calls, tokens | Absent | — |

---

## 4. Gap analysis against the vision

| Vision item | Today | Class | Path |
|---|---|---|---|
| Active Claude, Codex and agy sessions | Processes; Claude state | EXTEND | Extract session IDs: Claude register; Codex rollout `session_meta.id`; agy presence lock (E4) |
| Identities, roles, models, providers | Roles from records | EXTEND | Model: Claude `requestedModel` in the transcript, sparse in hooks (SessionStart optional, PostModelSwitch); Codex `turn_context.model` and `session_meta.model_provider` [V local]; agy `modelName` in every hook [V docs]. Claude provider is not in hooks; infer it from settings [I]. |
| Coordinator, planner, builder and reviewer relationships | None | NEW + D7 | Declared by `LAB_*` env vars; in-harness subagents through hooks |
| Parent-child and delegation | Process tree only | EXTEND / NEW | Claude `SubagentStart/Stop`. Codex `parent_thread_id`; key Codex subagent hook events on `agent_id`, because their `session_id` is the parent's. agy `invoke_subagent` tool events plus `rootConversationId` (links to the root, not the direct parent) [V docs] |
| Inter-agent communication and routing | None | NEW | Claude `SendMessage` tool and team-task hooks (recipient in `tool_input`); Codex `collabToolCall` (app-server, `exec --json`) and `inter_agent_communication_metadata` [V local]; agy `send_message` tool. Routing is shown as sender → recipient edges. Codex app-server thread routing is EXPERIMENT. |
| Current tasks and execution states | Record titles; coarse state | EXTEND | Claude `UserPromptSubmit`/`Stop`, `TaskCreated/TaskCompleted` (native task IDs), `TeammateIdle`; Codex `UserPromptSubmit`/`Stop`/`Interrupt` hooks plus rollout `task_started/task_complete/turn_aborted` [V local]; agy `Pre/PostInvocation`, `Stop` |
| Tool calls and shell commands | None | NEW (hooks) | Pre/PostToolUse in all three [V docs]. Codex hooks don't see hosted tools. |
| Git worktree assignment | None | EXTEND | cwd from hooks or `/proc`, plus `git rev-parse` by the collector; Claude `WorktreeCreate/Remove` |
| File modifications | None | NEW | Edit/Write/`apply_patch`/`edit_file` events; Claude `FileChanged`; optional `git status` per worktree |
| Test execution and results | None | **Inferred only** | Classify commands (`pytest`, `cargo test`, `npm test`…) plus exit status: "≈ test run". No harness emits test semantics [V]. |
| Review and approval pipeline | Records only | partly NEW | Permission prompts: Claude `PermissionRequest`/`PermissionDenied`, Codex `PermissionRequest` [V docs]; agy has no event. Review stages stay *reported* or *declared*. |
| Pending human decisions | Claude "waiting" | EXTEND | Claude `Notification(permission_prompt/idle_prompt)`; Codex `waitingOnApproval` (app-server only) |
| Failures and termination | Not running / idle | EXTEND | Claude `PostToolUseFailure`, `StopFailure`, OTel `api_error`; Codex `turn_aborted` [V local], `PostModelRequest` errors; agy tool `error`, `Stop.terminationReason`. Termination: PID gone, or a changed start time. |
| Retries | None | EXTEND / EXPERIMENT | Claude OTel `api_error` with `attempt`, headless `system/api_retry`; Codex `PostModelRequest` per attempt [V docs]; agy: repeated tool calls only [I] |
| Context utilisation and tokens | None | EXTEND | Codex: `token_count` with `model_context_window` [V local]. Claude: OTel `token.usage`. Claude context % comes from the statusline (TUI only), so in the desktop app it is an *estimate* from transcript `usage` [I] (E11). agy: headless or statusline only. |
| Compaction | None | EXTEND | Claude `PreCompact/PostCompact` and OTel `compaction`; Codex `compacted` records and hooks [V local]; **agy: no event (INFEASIBLE today**, beyond an undocumented transcript marker) |
| Machine and process association | Per-machine trees | EXTEND | The identity tuple (section 7) |
| Machine availability and uptime | Probe ok/fail; uptime | EXTEND | Probe success, `tailscale status` Online/LastSeen, boot identity change = reboot |
| Per-core CPU, temperatures, GPU, memory, swap | Mostly SUPPORTED | EXTEND | macOS CPU/GPU temperatures need private IOReport/SMC (EXPERIMENT, E12) |
| Storage throughput and IOPS | Usage only | EXTEND | `/proc/diskstats`; macOS IOBlockStorageDriver `Statistics` [V] |
| Network connections and latency | Rate only | EXTEND | `/proc/net/tcp*`, `netstat`; latency by `tailscale ping --tsmp` [V docs] |
| Process trees and lifecycle | 15 s snapshots | EXTEND / EXPERIMENT | Poll every 2–5 s. Linux proc connector, non-root since kernel 6.6 [V source] (E13). macOS kqueue per PID. |
| Per-process GPU | None | EXPERIMENT | NVML on the Charlie; DRM fdinfo on the Bravo (own user); `AGXDeviceUserClient` on the Macs (private; about half the clients carry GPU time) [V local] (E9) |
| Services and containers | None | EXTEND | systemd D-Bus/`systemctl` (read), `launchctl list`, cgroup v2 files. The Docker socket is root-equivalent (D12). |
| SSH sessions | None | EXTEND + EXPERIMENT | utmp (`who`). Filter out the collector's own sessions. Tailscale SSH sessions may not appear in utmp [A]. |
| Tailscale peer status | Not shown | EXTEND | `tailscale status --json`: Online, LastSeen, CurAddr/Relay, Rx/TxBytes [V local] |
| Power | GPU power only | INFEASIBLE without root / EXPERIMENT | RAPL is root-only; `powermetrics` needs root; IOReport is private [V] |
| Live terminal feed | None | NEW + D8 | Under the recommended privacy level the feed shows tool, classified verb, redacted command, exit status and duration, **with no output text**. A real terminal mirror (tool output or `tmux capture-pane`) reads agent output, so it is a D8 opt-in. |
| History, timelines, replay | None | NEW | Event store plus snapshots (section 8) |
| Multi-monitor wallboard views | One page | NEW | One URL per view, kiosk mode; cross-monitor focus via BroadcastChannel (same browser) or a hub "focus" channel. No wallboard machine is in the inventory yet. |

---

## 5. Harness instrumentation feasibility matrix

Each cell uses **your** taxonomy:
- **Direct (no change)**: readable today without touching the harness.
- **Needs instrumentation**: a hook, OTel or env install (D6).
- **Inferred only**.
- **Inaccessible**.

Each cell also says whether the source is documented or undocumented.

Installed versions: Claude Code 2.1.336, Codex CLI 0.169.0 (its docs track 0.174), agy 1.5.24.

| Signal | Claude Code | Codex CLI | agy |
|---|---|---|---|
| Session start/end | Needs instrumentation: `SessionStart` (startup, resume, clear, compact, fork), `SessionEnd`. Direct: the session register [undocumented] | Direct: rollout `session_meta` [undocumented]. Needs instrumentation: `SessionStart`; `SessionEnd` only on a normal close (a crash emits none; keep the PID fallback) | Needs instrumentation: `SessionStart`. **End: Inferred only** (no end hook) |
| Model / provider | Direct: transcript `requestedModel` [undocumented]. Needs instrumentation: sparse `model`, PostModelSwitch, OTel. Provider: Inferred | Direct: `turn_context.model`, `session_meta.model_provider` [undocumented]. Needs instrumentation: hook `model` | Needs instrumentation: `modelName` on every hook |
| Subagents | Needs instrumentation: `SubagentStart/Stop` (`agent_id`, `agent_type`); OTel `parent_agent_id`. Direct: `subagents/` transcripts [undocumented] | Direct: `parent_thread_id`, `agent_role` [undocumented]. Needs instrumentation: `SubagentStart/Stop` | Needs instrumentation (partial): `invoke_subagent` tool events, `rootConversationId` (root only) |
| Inter-agent messages | Needs instrumentation: `SendMessage` and team-task tool hooks | Direct: `inter_agent_communication_metadata` [undocumented]. Needs instrumentation: `collabToolCall` (app-server, `exec --json`) | Needs instrumentation: `send_message` tool hook |
| Turn / task state | Direct: register `status` [undocumented]. Needs instrumentation: `UserPromptSubmit`, `Stop`, `Notification`, `TaskCreated/Completed`, `TeammateIdle` | Direct: `task_started/task_complete/turn_aborted` [undocumented]. Needs instrumentation: `UserPromptSubmit`/`Stop`/`Interrupt` | Needs instrumentation: `Pre/PostInvocation`, `Stop`. Statusline `agent_state` (TUI only) |
| Tool calls / shell | Needs instrumentation: Pre/PostToolUse | Needs instrumentation: Pre/PostToolUse (local tools only, not hosted ones) | Needs instrumentation: Pre/PostToolUse (`run_command`…) |
| File edits | Needs instrumentation: Edit/Write, `FileChanged` | Needs instrumentation: `apply_patch` | Needs instrumentation: `write_file`/`edit_file` |
| Test runs | Inferred only | Inferred only | Inferred only |
| Approvals | Needs instrumentation: `PermissionRequest`, `PermissionDenied` | Needs instrumentation: `PermissionRequest` | **Inaccessible as an event** (statusline flag in TUI only) |
| Failures / retries | Needs instrumentation: `PostToolUseFailure`, `StopFailure`; OTel `api_error` with attempt | Direct: `turn_aborted` [undocumented]. Needs instrumentation: `PostModelRequest` | Needs instrumentation: tool `error`, `Stop.terminationReason`. Retries: Inferred |
| Token usage | Direct: transcript `usage` [undocumented]. Needs instrumentation: OTel `token.usage` | Direct: `token_count`, `token_usage_record` [undocumented]. Needs instrumentation: `PostModelRequest`, OTel | Inaccessible in hooks. Headless stream or statusline only |
| Context utilisation | Statusline (TUI only). Otherwise **Inferred** from `usage` | Direct: `model_context_window` + `last_token_usage` [undocumented] | Statusline (TUI only) |
| Compaction | Needs instrumentation: `PreCompact/PostCompact`; OTel `compaction` | Direct: `compacted` records [undocumented]; hooks | **Inaccessible** (undocumented transcript marker only) |
| cwd / branch / worktree | Direct: transcript `cwd`, `gitBranch` [undocumented]. Needs instrumentation: hook `cwd`, `WorktreeCreate/Remove` | Direct: cwd and git info in the rollout [undocumented] | Needs instrumentation: hook cwd. Branch: Inferred (collector runs git) |
| PID linkage | Direct: register `pid`↔`sessionId`, `procStart` [undocumented] | Direct: the PID holds `rollout-*.jsonl` open [undocumented format, observed link] | EXPERIMENT: `presence/<id>.lock` (E4) |
| Native OTel | Yes (env vars; traces beta, `parent_agent_id` on events and spans since 2.1.310) | Yes (`[otel]` in `config.toml`; logs, traces and metrics exporters are separate) | **No** (vendor telemetry to Google only; OTLP feature request open) |

**Hook behaviour that matters for safety [V docs and changelogs]:**

| Harness | How its hooks run, and how they fail |
|---|---|
| Claude | Sync by default, with matching hooks in parallel. `async: true` only on command hooks; async hooks have no timeout and are cancelled at `claude -p` teardown, so final Stop and SessionEnd writes can be lost in headless lanes. Fail-open unless `onFailure: "block"`. A **workspace-trust gate** holds back even user-level hooks in untrusted folders. Lanes started with `--bare` or `disableAllHooks` emit nothing. Hooks are documented to fire in desktop-app sessions. |
| Codex | Sync by default. `async: true` allows at most 8 per session, extras are queued, and they are cancelled at session end. `SessionEnd` is always sync (1 s default, 3 s max). Every event fails open by default; 0.174 adds an opt-in `onFailure: block`. **Every non-managed hook is skipped until its exact hash is trusted in `/hooks` on each host, and any edit needs re-trust.** The only alternatives are managed hooks or a per-run bypass flag, which we would not use. |
| agy | Sync (no async option documented). Per-hook `timeout`, default 30 s. **In 1.5.24 `PreToolUse` fails CLOSED:** a crash, timeout, invalid JSON or missing `decision` blocks every matching tool call. It fails open from 1.5.25. `PostToolUse` has failed open since 1.4.3. Hooks fire inside subagents since 1.5.22. The binary also contains an undocumented `UserPromptSubmit` path. |

**Other harness surfaces.**
- **ACP (Agent Client Protocol)** is a control channel owned by the client. It **cannot observe sessions you start yourself**: `session/load` only replays afterwards, and a proxy only sees sessions launched through it [V docs]. It is not an observability source.
- **Claude desktop app sessions** are covered by hooks (with the trust caveat above); the statusline is TUI-only [A].
- **Agent SDK and workflow subagents** report through the parent session's hooks [A] (E1).
- **The Codex desktop app** exposes app-server status, including `waitingOnApproval` [V docs].
- **No other agent harness binaries** were found on the Alpha [V: `which`]. The other machines were not inspected.

**OTel GenAI semantic conventions** are still in "Development" status (v0.1.0, 2026-11-21) [V]. Claude Code documents its own attribute names instead. Proposal: normalise to those conventions in our own adapters (section 8.1).

**Proposed observer-hook rule** (for your approval, as part of D6):
1. The hook gets the harness payload on stdin, including prompts and tool arguments.
2. It keeps only allow-listed metadata in memory, redacts it, and appends one JSON line to a local spool. There is no network and no lock.
3. It writes nothing to stdout or stderr and never returns decision fields (no permission decision, no added context).
4. It exits 0. Any internal error is swallowed.
5. **On agy, observe only through `PostToolUse`, `Pre/PostInvocation`, `Stop` and `SessionStart` until agy is ≥1.5.25.** If a `PreToolUse` observer is ever needed, it must always print `{"decision":"allow"}`.
6. Use async only on high-frequency tool events. Keep `Stop` and `SessionEnd` synchronous with a short timeout, so final events aren't lost.
7. **Latency target: under about 5 ms [A].** A Python hook costs about 10 ms or more just to start [V local], so meeting the target probably means a small shell or compiled helper (part of D3 and D6).
8. Never use any hook-trust bypass.

---

## 6. Cross-platform telemetry feasibility matrix

### 6.0 Lab inventory (from today's probe output) [V]

| Machine | OS | CPU | GPU | RAM | Kind | Probe transport |
|---|---|---|---|---|---|---|
| Alpha | omitted | omitted | omitted | omitted | omitted | omitted |
| Bravo | omitted | omitted | omitted | omitted | omitted | omitted |
| Charlie | omitted | omitted | omitted | omitted | omitted | omitted |
| Delta | omitted | omitted | omitted | omitted | omitted | omitted |
| Echo | omitted | omitted | omitted | omitted | omitted | omitted |

- **No single-board computer is in the lab today.** The SBC column below is a design target [A].

### 6.1 Matrix

| Metric | Linux, no root | macOS, no root | ARM SBC [A] | Needs root/caps | Class |
|---|---|---|---|---|---|
| Per-core use | `/proc/stat` ✔ in use | `host_processor_info` ✔ in use | ✔ | — | SUPPORTED |
| CPU frequency | `scaling_cur_freq` | per-cluster via IOReport (private) | usually ✔ | `powermetrics` (mac) | EXTEND / EXPERIMENT (mac) |
| CPU temperature | hwmon ✔ in use | SMC/IOReport (private, no sudo) | `thermal_zone0` | — | SUPPORTED (Linux) / EXPERIMENT (mac, E12) |
| GPU use | amdgpu sysfs ✔; NVML (no root) [A] | `ioreg IOAccelerator` ✔ in use | panfrost/panthor fdinfo; v3d only on kernel ≥6.8 | — | SUPPORTED / EXTEND |
| GPU memory (dedicated vs unified) | amdgpu VRAM **and** GTT (an APU needs both) ✔; NVML | IOAccelerator in-use system memory ✔ | shared | — | SUPPORTED |
| GPU temperature / power | hwmon (APU power **includes the CPU**) ✔; NVML | IOReport (private) | rare | — | SUPPORTED / EXPERIMENT |
| Memory, swap, pressure | meminfo; PSI `/proc/pressure/*` | `kern.memorystatus_level`, `vm_stat`, `vm.swapusage`, `kern.memorystatus_vm_pressure_level` ✔ | PSI may be missing | — | SUPPORTED / EXTEND |
| Disk usage | `statfs` ✔ | `statfs` ✔ | ✔ | — | SUPPORTED |
| Disk throughput / IOPS | `/proc/diskstats` | IOBlockStorageDriver `Statistics` ✔ | ✔ | — | EXTEND |
| Network rate | `/proc/net/dev` ✔ | `netstat -ib` ✔ | ✔ | — | SUPPORTED |
| Connections | `/proc/net/tcp*` | `netstat` | ✔ | eBPF for per-socket RTT | EXTEND |
| Process tree, CPU, RSS | `/proc` ✔ | `ps`/libproc ✔ | ✔ | — | SUPPORTED |
| Per-process IO | own user only | own user (rusage) | own user | `CAP_SYS_PTRACE`/root | EXTEND |
| Process lifecycle events | proc connector, non-root since kernel 6.6 (Ubuntu 24.04 and Arch yes; 22.04 GA no); else poll | kqueue `EVFILT_PROC` per PID, polling for new PIDs | same as Linux | eBPF; Endpoint Security (entitlement + system extension, **impractical**) | EXPERIMENT (E13) |
| Per-process GPU | DRM fdinfo (amdgpu, own user); NVML per PID | `AGXDeviceUserClient` GPU time (private) [V local] | fdinfo (check for `drm-engine-*`) | — | EXPERIMENT (E9) |
| Services | systemd D-Bus / `systemctl` | `launchctl list` (user domain) | ✔ | — | EXTEND |
| Containers | cgroup v2 files; the Docker socket needs the docker group (root-equivalent) | Docker Desktop socket | ✔ | — | EXTEND / D12 |
| SSH sessions | utmp | utmpx | ✔ | journal needs a group | EXTEND |
| Tailscale | `tailscale status --json`, `ping --tsmp`; `/metrics` at 100.100.100.100 (v1.78+, **same machine only**) | same ✔ | ✔ | Remote scrape needs `--webclient` + ACL (a config change) | EXTEND |
| Power | GPU hwmon only; **RAPL root-only** (a udev rule could grant a group, but that is a system change) | **`powermetrics` root**; IOReport private | PMIC rarely | root | INFEASIBLE without root / EXPERIMENT |

### 6.2 Off-the-shelf collectors (evaluated, not adopted)

| Collector | Verdict |
|---|---|
| node_exporter | Broad on Linux, thin on macOS (no GPU, no per-process data) [V]. |
| OTel Collector hostmetrics | Broad but heavy [A]. |
| Netdata | (measurement omitted) |
| gopsutil / Rust `sysinfo` | Good cross-platform libraries if a compiled collector is chosen later [V]. |

**Proposal:**
- Keep the native readers, as today.
- Optionally expose Prometheus text format as a side door, so Prometheus or Grafana could be pointed at the lab for debugging without becoming the UI (D18b).

**eBPF** adds exec/exit with arguments, per-process TCP bytes and round-trip time, and scheduler and IO latency.
- It needs `CAP_BPF` and `CAP_PERFMON` on kernel ≥5.8, with BTF [V man page / A].
- It is Linux-only.
- Proposal: an optional later module only (D12).

**AMD SMI.** The sysfs readers already cover the Bravo APU. `amd-smi` added APU metrics in ROCm 7.14 but drops several sections on APUs [V]. Prefer sysfs and fdinfo; treat amd-smi as optional, since it would mean installing ROCm.

---

## 7. Agent-to-infrastructure correlation strategies

### 7.1 Identity layers

| Entity | Proposed key | Source | Provenance | Class |
|---|---|---|---|---|
| Machine | `host_id` from config plus Tailscale node ID | config, `tailscale status` | Observed | EXTEND |
| Boot | `boot_id` (Linux `/proc/sys/kernel/random/boot_id`; macOS `kern.bootsessionuuid` [V local]) plus boot time | collector | Observed | EXTEND |
| Process instance | `(host_id, boot_id, pid, start_time)`, which **solves PID reuse** | Linux `/proc/PID/stat` field 22; macOS `proc_pidinfo` or `ps -o lstart`; Claude register `procStart` [V local] | Observed | EXTEND |
| Harness session | Claude `sessionId`; Codex `session_meta.id`; agy conversation UUID | register, hooks, rollout, presence | Observed | EXTEND |
| Session ↔ process | Claude register `pid`↔`sessionId` [V]; Codex: the PID holds `rollout-*.jsonl` open [V, already read]; agy presence lock (E4) | collector | Observed by open file handle (strong; undocumented format) | EXTEND / EXPERIMENT |
| Session continuity | One session maps to 1..N process instances (resume); a fork is a new session with `forked_from` (from `SessionStart.source`) | hooks | Observed | NEW |
| Logical agent ("Builder 103") | `LAB_AGENT_ID` set at launch. Expected in hook events if hooks inherit the agent's environment: documented for Claude, unverified for Codex, agy and tmux (E5) | hooks | **Declared** | NEW + D7 |
| Role, task, parent | `LAB_ROLE`, `LAB_TASK_ID`, `LAB_PARENT_AGENT` | hooks | Declared | NEW + D7 |
| Fallback agent identity | today's label matching | probe | **Inferred** (shown "≈") | SUPPORTED |
| Repository / worktree | `git rev-parse --show-toplevel --git-common-dir` + branch, run by the collector per session cwd (cached) | collector | Observed | EXTEND |
| Tool execution | `tool_use_id` / `toolCall.id` | hooks | Observed | NEW |
| Resource consumption | process-tree sums per process instance → session → agent | collector | Observed (explicit attribution rules) | EXTEND |
| Communication / delegation | message and subagent events with sender and receiver IDs; cross-harness launches via `LAB_PARENT_AGENT` | hooks, rollout | Observed / Declared, else Inferred | NEW |

**Why environment variables, and not reading `/proc/PID/environ`:** reading another process's environment exposes every secret in it. A hook reading **its own** environment for four named variables exposes nothing else. Lanes that are already running stay "inferred" until they are next launched normally. Nothing is restarted for this.

### 7.2 Hard cases

- **PID reuse.** Never key on a PID alone.
- **Process termination.** An instance has ended when its PID is gone, or is present with a different start time. Show the session as "ended (process gone)", not "idle".
- **An agent running on a remote machine.** It is a process on that machine, so correlation stays on that machine. Where it was launched from is visible to its hooks through their own `SSH_CONNECTION` (declared by environment).
- **Agents inside tmux.** They are labelled through the pane-PID ancestor lookup (`probe.py:330–334`).
- **Agent-initiated remote commands** (an agent runs `ssh charlie …`).
  - The calling machine sees the `ssh` child in the agent's tree, with its source port (observed).
  - The target sees an `sshd` session whose `SSH_CONNECTION` carries that port.
  - Matching (calling machine, source port) gives an **observed** link with no config change (EXPERIMENT, E14).
  - A declared alternative (`SendEnv LAB_TOOL_ID`) needs an sshd config change (D-item, not proposed now).
- **Detached children** (reparented to init) fall out of today's sums. Linux cgroups or process groups could keep them (EXPERIMENT).
- **Clocks and ordering.**
  - Stamp every event with `host_id`, `boot_id`, boot time, a **persisted per-machine sequence number**, monotonic time and wall time. The hub adds its own ingest time.
  - Order within a machine by the persisted sequence (`boot_id` identifies a boot but cannot order boots).
  - Order across machines by ingest time, and show machine times corrected by a per-machine offset estimated from heartbeats.
  - Hybrid logical clocks are unnecessary with a single hub.
  - `chrony` on the Linux machines would tighten skew, since `systemd-timesyncd` is SNTP-only [V]. That is an install, so it is your call (D20).

### 7.3 Showing provenance honestly

Every entity, edge and status carries its provenance and the event IDs that justify it:

| Provenance | Meaning |
|---|---|
| observed | We saw an event or a process. |
| declared | Launch-time environment variables. |
| reported | Coordinator records in `dashboard.json`. |
| inferred | A heuristic. |

The UI draws:
- **observed** solid;
- **declared and reported** outlined;
- **inferred** dashed, with a "≈" prefix.

Only observed events animate. A packet moves along an edge only when a real message or hand-off event with that ID happened, and clicking any animated element opens its source event.

---

## 8. Architectural alternatives and trade-offs

| Option | What it is | Pros | Cons | Effort |
|---|---|---|---|---|
| **A. Extend in place** | Keep the 15 s SSH pull; add history buffers, more readers, and hooks writing spools that the probe reads | Smallest change; nothing resident | 15 s granularity remains; probe start-up cost grows; no real event stream | Low |
| **B. Evolve to hub and spool (recommended)** | A resident, low-priority collector per machine samples hardware every 1–5 s and tails hook spools, rollouts and registers into a local event log. The hub (an evolved `live.py`) pulls each machine's log cursor over SSH (no new listening ports), stores it, and serves SSE and snapshots. The old probe path stays as a fallback. | Events in seconds [A, measure in E6]; no inbound ports on the machines; survives hub outages (the spool buffers); incremental | A resident process per machine (D17); collector versioning | Medium |
| **B′. Push variant** | Same as B, but collectors POST batches to the hub over the tailnet (HTTPS via `tailscale serve`, a token per machine) | Lowest latency; the hub needs no SSH keys | A new listener and authentication surface on the hub | Medium |
| **C. Off-the-shelf stack** | OTel Collector + Prometheus/VictoriaMetrics + Loki + Grafana, with a custom UI on top | Mature storage and query | 4+ services; weak on macOS; fights the bespoke look; no native process trees or agent graphs | Medium-high; heavy to run |
| **D. Rewrite (the pasted proposal)** | Rust daemon + Rust/Axum backend + React/TS + Delta.js + Three.js | Fast typed binaries | Cross-compiling for every platform; discards a working, verified system; months before parity | High |

**Recommendation: B, grown out of A** (D2). Proposal details, each needing your approval:
- **Collector language (D3).** Python standard library first, reusing the `probe.py` readers verbatim, so nothing needs installing. Rewrite in Rust or Go only if E6 fails the budgets, on Echo (the smallest machine today) or on a future SBC.
- **Transport (D4, D19).** SSH cursor pull first, over **tailnet names** instead of today's LAN addresses, using a **restricted forced-command key** that can only read the spool (D18). Consider B′ push later if latency demands it.
- **Hub location (D5).** The Alpha, where it runs now. Moving to the always-on Delta is a P6 option.
- **Storage (D21).** SQLite in WAL mode, chosen because it ships with Python, so nothing needs installing. The alternative is rotated JSONL files.
- **Discovery (D24).** Machines are registered explicitly in config, as today. `tailscale status` may **suggest** unlisted peers in the UI but never adds them by itself.

### 8.1 Normalised event schema v0 (proposal)

**Event kinds:**
- `session.start` / `session.end`
- `turn.start` / `turn.end`
- `tool.start` / `tool.end`
- `file.edit`
- `subagent.start` / `subagent.end`
- `message.send`
- `approval.request` / `approval.resolve`
- `compaction`
- `token.usage`
- `proc.start` / `proc.exit`
- `host.sample`
- `gap`

**Common fields:** `host_id`, `boot_id`, `host_seq`, `ts_host`, `ts_mono`, `ts_ingest`, `harness`, `session_id`, `agent_id` (declared or inferred), `proc` (pid + start time), `provenance`, `source` (adapter + harness version), plus the kind-specific payload. Attribute names follow the OTel GenAI conventions where they exist (`gen_ai.agent.id`, `gen_ai.tool.name`, `gen_ai.usage.input_tokens`…).

**Adapter contract.** Each adapter (Claude hooks, Claude register, Codex rollout, Codex hooks, agy hooks, agy presence, host sampler) declares:
- its input;
- a **format-version guard**, which fails closed: an unrecognised format emits an `adapter.unsupported` event instead of guessing;
- the kinds it emits.

**Recovery.** The per-machine sequence persists across restarts. If the hub's cursor is older than the oldest spool segment, the hub records a `gap` event and the UI shows "data missing from T1 to T2". It never interpolates.

**Data model sketch (proposal; D21).**

| Table | Contents |
|---|---|
| `events` | Append-only: the normalised events above |
| `metrics` | Raw samples, downsampled to 1-minute and 15-minute rollups |
| `entities` | id, type, attributes, first/last seen, provenance |
| `edges` | src, dst, type, provenance, evidence event |
| `snapshots` | A full state every 60 s, for replay |

One pure reducer, `(state, event) → state`, is shared by the live view, replay and the browser.

**Live streaming to browsers (D22).**
- SSE: one multiplexed stream per page with `id: seq`. `Last-Event-ID` resumes after network blips.
- On page load the client asks `?since=` its last sequence number, or starts from a fresh snapshot.
- When the EventSource closes, the stream is rebuilt.
- Serve over HTTP/2 through `tailscale serve`, so several views don't hit the 6-connection HTTP/1.1 limit.
- Background tabs keep the SSE stream for ingest. Network callbacks aren't timer-throttled, whereas Chrome limits timers in tabs hidden for more than 5 minutes to once a minute [V].
- Tabs refresh from a snapshot on becoming visible. Polling is only for clients without SSE.

**Backpressure and rate.**
- Collectors drop metric samples before events.
- Spools are bounded (rotated at about 20 MB).
- The hub coalesces metrics to ≤1 Hz per series.
- A lagging client gets a snapshot, not a backlog.

**Partial failure.**
- Collectors keep spooling while the hub is unreachable.
- The hub resumes from the last acknowledged cursor.
- The UI marks a machine "stale since T", and never shows old values as live.

---

## 9. Visualization technology evaluation and layout workshop

### 9.1 Technology (recommendations pending approval; versions checked 2026-12-06)

| Need | Primary | Fallback | Why | Class |
|---|---|---|---|---|
| Agent graph (20–200 nodes) | **force-graph** (Canvas 2D, MIT, 1.52.1). `dagMode:'td'` over **delegation links only** (they form a tree). `emitParticle` on the existing link per real event; replies use a reversed particle direction, not new links. A non-throwing `onDagError` guard. | Cytoscape.js + dagre (grouped nodes) | Packets built in; redraw pauses when settled; no build step [V README] | NEW |
| Lab topology (5–10 machines) | 2D, same stack, fixed positions | — | 3D adds no information at this scale [I] | EXTEND (SVG traces exist) |
| 3D | Optional "showcase" view only: 3d-force-graph / three.js r187, classic WebGL renderer; off by default; never on the wallboard | none | WebGPU still uneven (Safari partial; Firefox on Linux unconfirmed) [V caniuse] | NEW, optional (D11) |
| Delta.js + Graphology | Only beyond ~5k nodes. Graphology could still serve as an in-browser graph store [A] | — | Delta v4.0.0 shipped 2026-10-08 (now 4.0.6), built for far larger graphs [V npm] | — |
| Time-series detail | **uPlot** (MIT, 1.6.32, ~51 KB minified / ~22 KB gzipped) | ECharts (brushing for history) | Lowest CPU per streaming chart [V author benchmark, a self-claim] | NEW |
| Sparklines (50–200 series) | Batched drawing on 1–few shared canvases, once per second | uPlot | Avoids 200 canvas contexts [I] | NEW |
| Log / execution feeds | Virtualised DOM ring buffer (~5k lines, selectable, searchable) | xterm.js 6 (DOM renderer), only for a terminal mirror under D8 | Few WebGL contexts per page; logs aren't terminals [I] | NEW |
| Process trees | Virtualised tree table (btop-style columns, heat cells) | d3-hierarchy icicle on canvas | Exact and searchable | NEW |
| Timeline and replay | Custom canvas swim-lanes | vis-timeline for session lists | Scales to thousands of events [A] | NEW |
| Framework | **Vanilla ES modules + import maps + vendored libraries, no build step** (matches today) | Svelte 5 if state wiring grows | Every chosen library works without React. React's per-update cost across hundreds of widgets is [I], not measured (E8 would test it). | D10 |
| Fonts and assets | Vendored locally | — | Fixes L9 | EXTEND |
| WebSockets vs SSE | **SSE** | WebSockets | A read-only scope needs one-way delivery; SSE resumes with `Last-Event-ID` over plain HTTP [V WHATWG]. WebSockets (RFC 6455) add a return channel we don't need. | D22 |

**Performance rules** for any option:
- one shared rAF loop with dirty flags, drawing only while something animates;
- nothing drawn when the page is hidden;
- no infinite CSS animations (one blink animation once cost VS Code about 13% CPU [V issue #22900]);
- canvas DPR capped at 1.5;
- prefers-reduced-motion swaps packets for highlights.

### 9.2 Layout workshop (your choice)

The workshop is at [`workshop/index.html`](workshop/index.html). It offers four options. All four keep:
- the approved theme (matte black, faint grid, one neon per machine, amber review, orange waiting, Chakra Petch and IBM Plex Sans);
- every current feature;
- the new event animations, driven by **one shared simulator of labelled sample data** (`workshop/sample-data.js`), so the options differ only in layout and orientation.

| Option | Orientation | Answers best | Trade-off |
|---|---|---|---|
| **A · Circuit Wallboard** | Portrait, scrolls; today's structure evolved | "What is each machine's crew doing?" | Cross-machine relationships stay implicit |
| **B · Mission Graph** | Landscape, one screen; relationship graph centre stage | "Who is working for whom right now?" | Less room for per-agent text |
| **C · Lanes** | Landscape timeline; agents as lanes | "What happened, in what order?" (replay, drift) | Topology less visible |
| **D · Pipeline Bus** | Landscape, dense terminal; machine blocks → event bus → plan/build/review/merge/approval columns | "Where is work in the pipeline?" | Busiest; needs a large screen |

The options can be combined, for example B or D on a wall monitor, A on laptop and phone, and C as the replay view, all fed by the same event stream. Choosing one sets design direction only (D25).

---

## 10. Security and privacy considerations

**Scope.** The initial platform is observational: no remote execution and no control features. Even so:
- today's probe already runs read-only Python code on each machine over SSH;
- Option B adds a resident, low-priority collector on each machine (D17);
- the hub reads spools over SSH.

None of them signals, stops or changes agent processes.

| Area | Proposal |
|---|---|
| Least privilege | Collectors run as your user, never root. Privileged modules (eBPF, `powermetrics`, RAPL, the Docker socket) are off, each needing its own approval (D12). |
| Hub credentials | Today the Alpha holds **full-shell SSH** to every machine. Proposal: a dedicated collector key in `authorized_keys` with `restrict,command="<read-spool-cursor>"`, so it can only read the spool (D18). The ControlMaster socket folder stays mode 700 (it is now). |
| Machine identity / authentication | SSH host keys and your aliases, switched to tailnet names (D19). Any push variant uses a per-machine token plus `tailscale whois`. |
| Encrypted transport | **Today's probes travel over the home LAN** (SSH-encrypted, L14). Proposal: tailnet names for the collector (D19). UI: move behind `tailscale serve` HTTPS, never Funnel (D15). **Prerequisite:** enable MagicDNS and HTTPS certificates in the Tailscale admin console (this tailnet has no certificate domains yet [V]). **Trade-off:** the phone must run Tailscale, and the plain-Wi-Fi `--lan` link stops working. |
| Access control | `tailscale serve` identity headers (`Tailscale-User-Login`) identify the user, **only for requests that arrive through serve**. The backend binds to 127.0.0.1 only. Other local processes on the hub could forge the header, which is acceptable on a single-user hub [I]. Keep the key as a second factor during the transition. |
| Command and argument redaction | Redact **on the source machine, before writing the spool**. Keep tool name, executable and a classified verb (test, build, git…). Mask argument values matching secret patterns (tokens, keys, `--password`, URLs with credentials, `KEY=value`). Full command text only if you opt in per machine (D8). |
| Environment variables | Never read other processes' environments. Hooks read only the four `LAB_*` variables from their own. |
| Process inspection | Today's rule stays: no command lines, full paths or user names in output (`probe.py:11–13`). |
| Conversation and log privacy | No prompts, responses or tool output captured by default. **Hooks receive these on stdin and discard them in memory.** agy's `lastUserInput` and statusline email are dropped. **If OTel is used (D26):** keep Claude's content flags off; set Codex `otel.tool_result.max_bytes = 0` and pin `otel.log_user_prompt = false` and `otel.log_agent_responses = false`; `[analytics] enabled = false` turns off Codex's built-in exporter only. The existing conversation feed stays opt-in and live-only. |
| Retention (D9) | Raw metrics 24 h; 1-minute rollups 30 d; 15-minute rollups 1 y; events 30 d; replay snapshots 7 d; spools rotated at 20 MB. |
| Malformed or untrusted telemetry | Schema-validate every record at the hub with size caps, extending today's `sane()` (`snapshot.py:52`). Length-limit strings and escape them at render, as `esc()` does today. Drop unknown kinds. Treat every machine's data as untrusted. |
| Resource limits | **Linux:** a systemd user unit with `Nice=10` and `MemoryMax=64M`. `CPUQuota=5%` works only where the user manager delegates the cpu controller (check `systemctl show user@$(id -u).service -p Delegate`); otherwise rely on Nice. `IOSchedulingClass=idle` is honoured only by the BFQ scheduler. **macOS:** a LaunchAgent with `ProcessType=Background` and `LowPriorityIO`. |
| Failure isolation | Hooks fail open (except agy 1.5.24 `PreToolUse`, which we won't use) and never touch the network. A collector crash never affects agents. A dead hub only stops the display, since spools buffer. |
| Supply chain | Vendor front-end libraries with pinned hashes; no CDN at run time. |

---

## 11. Performance and resource overhead

**Measured today [V]:**

| Component | Cost |
|---|---|
| One probe run on the Alpha | (measurement omitted) |
| Live server process alone | (measurement omitted) |
| Total on the Alpha | (measurement omitted) |
| Linux machines | Not measured [A: likely below that] |
| Browser | One CSS animation |

**Targets, not measurements** (to verify in E6 and E8):

| Component | Target |
|---|---|
| Collector, per machine, steady state | (measurement omitted) |
| Observer hook | < 5 ms p99 added per event [A] (probably needs a shell or compiled helper; Python starts in ≈10 ms+) |
| Hub | (measurement omitted) |
| Browser, Alpha, visible, normal activity | (measurement omitted) |
| Wallboard at 4K | < 10% CPU, < 15% GPU; DPR ≤ 1.5 |
| Hidden tab | ~0% rendering |
| Packets in flight | ≤ 200; motion only while real events occur |

**Proposed sample cadence:**

| Readings | Cadence |
|---|---|
| CPU, memory, GPU | 2 s |
| Disk, network, process table | 5 s |
| Tailscale and services | 30 s |
| Harness events | as they happen |

The cadence is configurable per machine.

---

## 12. Technical uncertainties

| # | Uncertainty | Status |
|---|---|---|
| U1 | Claude hooks in desktop-app sessions | **Documented to fire** [V]. Still to confirm on 2.1.336: which settings sources desktop sessions read; the workspace-trust gate; lanes run with `--bare` (E1). |
| U2 | Claude context % outside the TUI | Only an estimate from transcript `usage` (E11) |
| U3 | agy hooks | Global and workspace locations documented; hooks run inside subagents (1.5.22) [V]. Still to test: latency with a short timeout, `SessionStart` on resume, and the 1.5.24 `PreToolUse` fail-closed bug (avoid; E2). |
| U4 | Codex hooks on 0.169 vs the 0.174 docs | Untrusted hooks are **skipped**, not blocking, until trusted per hash on each machine [V docs] (E3). |
| U5 | Which process holds the agy presence lock | E4 |
| U6 | `LAB_*` variables through tmux, ssh, codex and agy into hooks | E5 |
| U7 | Python collector footprint on Echo (8 GB, the smallest machine) | E6 |
| U8 | Clock skew across the five machines, Macs after sleep | E7 |
| U9 | Private macOS interfaces (IOReport/SMC, AGX per-process GPU) on macOS 26/27 | E9, E12 |
| U10 | Proc-connector availability per kernel | E13 |
| U11 | Undocumented formats across upgrades | Format guards plus fixtures (E15) |
| U12 | Matching agent-initiated SSH across machines | E14 |

---

## 13. Recommended proof-of-concept experiments

**Ground rules for every experiment:**
- Each one is explicitly approved first.
- Each runs in a **scratch folder or scratch session**, with hooks installed only at project/workspace scope there:
  - Claude: `.claude/settings.local.json` or a `--settings` file;
  - agy: `.agents/hooks.json`;
  - Codex: a trusted scratch-project `.codex/hooks.json`.
- **Never** in `~/.claude/settings.json`, `~/.gemini/config/hooks.json` or `~/.codex/config.toml` while lanes are running.
- No Continuity lane is touched.

| # | Experiment | Pass criterion |
|---|---|---|
| E1 | Claude spool hook in one scratch CLI session and one scratch desktop session | Start, tool, subagent and compaction events arrive; added latency measured; U1 settled |
| E2 | agy spool hook (PostToolUse, Invocation, Stop, SessionStart only) in a scratch agy session | Loads from the documented path; latency measured; U3 settled |
| E3 | Codex hook plus rollout-tail parity in a scratch project (0.169) | Same turn, tool and token events from both; trust flow documented |
| E4 | Session ↔ PID linkage table, all three harnesses, Alpha and Bravo (read-only) | Every running session linked, with the method labelled |
| E5 | `LAB_*` propagation through tmux, ssh, codex and agy into hooks (scratch) | Variables visible in hook events on every path |
| E6 | Python collector prototype, read-only, 24 h on the Bravo, Charlie and Echo | Meets the section 11 targets |
| E7 | Heartbeat clock-offset measurement for 24 h, including Mac sleep/wake | Offsets known |
| E8 | Front-end spike replaying recorded sample events; 24 h soak on the Alpha and a 4K display | Meets the browser targets; no heap growth |
| E9 | Per-process GPU: NVML (Charlie), fdinfo (Bravo), AGX user clients (Macs) | Attribution works or is ruled out |
| E10 | `tailscale serve` HTTPS plus identity headers from the iPhone (a config change; needs D15 approval) | Works without `--lan` |
| E11 | Claude context estimate vs the statusline in one CLI session | Error measured |
| E12 | Non-root IOReport/SMC temperature and power on Alpha and Echo | Works or ruled out per macOS version |
| E13 | Proc-connector subscription as a normal user on the Bravo and Charlie | Works or poll |
| E14 | Matching agent-initiated SSH by source port | Link observed, or ruled out |
| E15 | Recorded format fixtures per installed harness version; adapters fail closed on unknown versions | Tests pass; an unknown format is flagged, not guessed |

---

## 14. Proposed incremental roadmap

Every phase leaves the classic page and the live server working, and every phase can be reversed.

| Phase | Content | Outcome |
|---|---|---|
| **P0 Foundations** | Git (D1). Parser tests with recorded fixtures. Mark inferred statuses "≈" (D13). Memory read via `kern.memorystatus_level` (same numbers). Vendor fonts and QR. Quiet the log. **Confirm or re-register the hourly refresh task (D27).** Fill in Echo's role (D23). | The same dashboard, safer, honest, and the published page current |
| **P1 Read-only event spine** | E4, E6, E7. Collector v0 (Python) reads only what exists today: process table with start times, Claude register, Codex rollout tail (turns, tokens, compactions, context window), agy presence. Hub: event store, SSE, `/history`, cursor pull over tailnet names with a restricted key. Absorbs improvement-plan Phase 2 (history, sparklines). | Real history and events, **with no harness configuration changes** |
| **P2 Opt-in harness hooks** | E1–E3, E5, then observer hooks per harness and per machine, one machine at a time. The `LAB_*` convention in the coordinators' lane-start procedure. | Tool calls, edits, subagents, messages, approvals, failures |
| **P3 Correlation and graph** | Entities and edges with provenance; agent ↔ process ↔ machine drill-down; worktree mapping | "Select an agent, see its compute", and the reverse |
| **P4 Ops-center UI** | The layout you choose from the workshop; wallboard routes; multi-monitor; E8 | The command center |
| **P5 Replay, alerts, access** | Replay scrubber; Tailscale Serve HTTPS and PWA (improvement-plan Phase 1); alerts (improvement-plan Phase 3); Tailscale peer health | Post-mortems of context drift; phone access anywhere |
| **P6 Optional depth** | eBPF (Linux); Rust collector if E6 demands it; hub on the Delta (improvement-plan Phase 4); 3D showcase; per-process GPU (E9) | Only where it earns its cost |

**Timing:** `improvement-plan.md` says no dashboard work starts until you finish your current project. This roadmap respects that unless you decide otherwise (D16).

---

## 15. Decisions requiring your approval

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Version control and code location | (a) `git init` in place in both folders: no paths change; (b) a new repo at `~/agent-dashboard`, with the skill as a thin wrapper; this must keep the skill's script paths working or the hourly task breaks; (c) a separate repo. All need `.gitignore` for `.live-key`, `.s/`, `.run/`, `metrics.json`, and no remote push unless you ask. | **(a) first**, then (b) when P1 starts |
| D2 | Overall approach | A / B / B′ / C / D (section 8) | **B, grown from A** |
| D3 | Collector language | Python now and re-decide after E6; Rust or Go from day one | **Python now** |
| D4 | Machine → hub transport | SSH cursor pull or push over the tailnet | **SSH pull first** |
| D5 | Hub location | Alpha, or Delta (always on) | **Alpha until P6**, then revisit |
| D6 | Install observer hooks (per harness, per machine) | yes after E1–E3 / no | Yes, opt-in, one machine at a time; agy hook limits per section 5 |
| D7 | `LAB_*` identity convention in lane launches | adopt / not | **Adopt** (new launches only) |
| D8 | Content capture | (a) metadata; (b) + redacted commands; (c) + full commands; (d) + prompts; (e) + live terminal output mirror | **(b)** |
| D9 | Retention | section 10 defaults or yours | Defaults |
| D10 | Front-end stack | vanilla + vendored libraries; Svelte 5; React/TS | **Vanilla + vendored** |
| D11 | 3D | none / optional showcase / primary | **Optional showcase, off by default** |
| D12 | Privileged telemetry (eBPF, `powermetrics`, RAPL, Docker socket) | none / per item | **None initially** |
| D13 | Inferred statuses on today's page | mark "≈"; remove the heuristics; leave as-is | **Mark "≈"** |
| D14 | Classic page with 5 machines | keep 3+2; add a dedicated layout | Your call |
| D15 | UI exposure | keep `--lan` HTTP; `tailscale serve` HTTPS and drop `--lan` (needs MagicDNS + HTTPS certificates; the phone needs Tailscale) | **Tailscale Serve** (P5 or earlier) |
| D16 | Timing | wait for the current project; start P0 now | Your call (P0 is low-risk) |
| D17 | Resident collector service per machine (systemd user unit / LaunchAgent) | which machines, or none | All five, after E6 |
| D18 | Restricted forced-command SSH key for the collector; (b) an optional Prometheus `/metrics` side door and on which interface | yes / no | **Yes** (key); `/metrics` later, tailnet-only |
| D19 | Collector transport over tailnet names instead of LAN aliases | new aliases such as `bravo-ts` / change existing | **New aliases**, leave yours untouched |
| D20 | `chrony` on the Linux machines | install / skip | Optional, after E7 |
| D21 | Event storage | SQLite (stdlib) or rotated JSONL | **SQLite** |
| D22 | Browser transport | SSE (+ polling fallback) or WebSockets | **SSE** |
| D24 | Machine registration | explicit config; auto-add from `tailscale status` | **Explicit** (UI suggests, never adds) |
| D25 | **Layout direction from the workshop** | A / B / C / D / a combination | Your call. If you want my pick: B or D on a wall monitor plus A on laptop and phone, with C as the replay view [I] |
| D26 | Enable native OTel exporters (content flags off) | yes / no | Not needed for P1–P2; revisit |
| D27 | Hourly published snapshot | re-register the refresh task; retire it in favour of the live page | **Re-register**, updated for 5 machines |

---

## 16. References

### Source code (read in full)

- `~/.claude/skills/agent-dashboard/`
  - `scripts/probe.py`, `snapshot.py`, `live.py`, `build.py`, `chat.py`, `agent-dash`, `new_dashboard.py`, `add_live_server.py`
  - `assets/template.html`
  - `SKILL.md`, `improvement-plan.md`
- `~/agent-dashboard/lab-network/`: `dashboard.json`, `metrics.json` (structure only), `.run/live.log`
- `~/.claude/scheduled-tasks/lab-network-dashboard-refresh/SKILL.md`

### Local read-only checks

- **Claude:** session register keys; transcript record types (`usage`, `requestedModel`, `gitBranch`, `subagents/`).
- **Codex:** rollout record types (`session_meta`, `turn_context`, `task_started/complete`, `turn_aborted`, `token_count` with `model_context_window`, `compacted`, `inter_agent_communication_metadata`); `codex features list`.
- **agy:** `--help`, changelog, binary strings; `presence/`, `conversations/` and log layout.
- **Tailscale:** `tailscale status --json` fields.
- **macOS sysctls:** `kern.memorystatus_level`, `kern.memorystatus_vm_pressure_level`, `kern.bootsessionuuid`.
- **`man memory_pressure`.**
- **Probe timing:** `/usr/bin/time -l`.
- **Scheduled tasks list.**
- **SSH aliases:** LAN vs tailnet (addresses not recorded here).
- **Echo probe** over `ssh echo`.

### Harness documentation

- **Claude Code:**
  - https://code.claude.com/docs/en/hooks
  - https://code.claude.com/docs/en/monitoring-usage
  - https://code.claude.com/docs/en/statusline
  - https://code.claude.com/docs/en/headless
  - https://code.claude.com/docs/en/claude-directory
- **Codex:**
  - https://developers.openai.com/codex/hooks
  - https://developers.openai.com/codex/config-advanced
  - https://developers.openai.com/codex/config-reference
  - https://developers.openai.com/codex/noninteractive
  - https://developers.openai.com/codex/app-server
  - https://github.com/openai/codex (`codex-rs/protocol/src/protocol.rs`, `codex-rs/exec/src/exec_events.rs`)
- **Antigravity CLI:**
  - https://antigravity.google/docs/hooks
  - https://antigravity.google/docs/cli/headless
  - https://antigravity.google/docs/cli/statusline
  - https://antigravity.google/docs/cli/acp
  - https://antigravity.google/docs/commands/compact
  - https://github.com/google-antigravity/antigravity-cli/issues/366
  - `agy changelog`
- **ACP:** https://agentclientprotocol.com/protocol/transports, `/protocol/prompt-turn`, `/rfds/proxy-chains`
- **OTel GenAI conventions:** https://github.com/open-telemetry/semantic-conventions-genai

### OS and GPU telemetry

- Kernel docs:
  - https://docs.kernel.org/gpu/drm-usage-stats.html
  - https://docs.kernel.org/gpu/amdgpu/thermal.html
  - https://docs.kernel.org/gpu/amdgpu/driver-misc.html
  - https://docs.kernel.org/accounting/psi.html
- Man pages:
  - https://man7.org/linux/man-pages/man5/proc_pid_io.5.html
  - https://man7.org/linux/man-pages/man7/capabilities.7.html
- RAPL restriction: https://ubuntu.com/security/CVE-2020-8694
- NVML: https://docs.nvidia.com/deploy/nvml-api/
- AMD SMI: https://rocm.docs.amd.com/projects/amdsmi/
- Process monitors and libraries:
  - https://github.com/Syllo/nvtop
  - https://github.com/vladkens/macmon
  - https://github.com/prometheus/node_exporter
  - https://github.com/ncabatoff/process-exporter
  - https://github.com/open-telemetry/opentelemetry-collector-contrib (hostmetricsreceiver)
  - https://learn.netdata.cloud/docs/netdata-agent/resource-utilization
  - https://github.com/shirou/gopsutil
  - https://docs.rs/sysinfo
- Tailscale:
  - https://tailscale.com/kb/1482/client-metrics
  - https://tailscale.com/kb/1080/cli
  - https://tailscale.com/kb/1312/serve
  - https://pkg.go.dev/tailscale.com/ipn/ipnstate
- Clock sync:
  - https://chrony-project.org/comparison.html
  - https://www.freedesktop.org/software/systemd/man/latest/systemd-timesyncd.service.html

### Visualization and transport

- Graph libraries:
  - https://github.com/vasturiano/force-graph
  - https://github.com/jacomyal/delta.js/releases
  - https://blog.js.cytoscape.org/2025/01/13/webgl-preview/
- three.js and WebGPU: https://threejs.org/manual/en/webgpurenderer, https://caniuse.com/webgpu
- Charts and terminals: https://github.com/leeoniya/uPlot, https://github.com/xtermjs/xterm.js/releases/tag/6.0.0
- Transport and throttling:
  - https://html.spec.whatwg.org/multipage/server-sent-events.html
  - https://developer.mozilla.org/en-US/docs/Web/API/EventSource
  - RFC 6455
  - https://developer.chrome.com/blog/timer-throttling-in-chrome-88
- Animation cost case: https://github.com/microsoft/vscode/issues/22900
