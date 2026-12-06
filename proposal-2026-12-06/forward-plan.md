# Lab Operations Center: forward plan

Proposal · 2026-12-06 · Part 4 (the plan for the work ahead)

This ties together [Part 1, the investigation](investigation-report.md), Part 2, the terminal integration (kept private, not in this repository) and [Part 3, accounts and usage](accounts-and-usage-panel.md), plus your decisions so far. It is a plan only. Nothing in it starts until you approve it, phase by phase.

## Where things stand

**Done (research and design):**
- The investigation (Part 1) and the terminal design (Part 2, kept private).
- The accounts and usage panel investigation (Part 3).
- Workshop rounds 1 and 2. You chose **Option D, Pipeline Bus**, and the **Command Tree + Signal Matrix** graph, which sits in a fixed bottom panel with a Tree | Ring switch.
- Echo added to the live dashboard; the stale conversation feed removed.

**In progress:**
- The Tree | Ring prototype: the build and its review are done; the iPhone Duo fit is under way, and the collapsible legend comes next.
- The iOS app shell, in its own session (`~/lab-ops-ios`).

**Decided by you:**
- **Layout:** Option D + Tree | Ring; one accounts panel. The conversation picker is **dropped** (owner, 2026-12-06): no conversation view in the dashboard or the app.
- **Terminal:** Arcane, shell only; terminal agents on each machine with a Alpha SSH fallback; the terminal agents are separate from the probes.
- **In-app sign-in:** the Face ID device key (D59 d).
- **Server:** moves to the Delta when final, and the Swift app points at the Delta.
- **iOS app:** 5 tabs, with the tab controls in the Duo's side bar if the system allows it.

## The order of work

Five tracks run in this order. A track starts only when you approve it. Every phase keeps today's dashboard working and can be reversed.

### Track 1: dashboard foundations and honest data (Alpha)

| Step | What | Result |
|---|---|---|
| P0 Foundations | Git for the lab code (D1). Mark inferred statuses "≈" (D13). Fix the hourly snapshot (D27). Echo's role (D23). Parser tests. | The same dashboard, honest and under version control |
| P1 Event spine | A read-only collector (separate from the terminal agents). Event store (SQLite), live stream (SSE), history. No harness changes. | Real history and events instead of 15-second snapshots |
| P2 Harness hooks | Opt-in observer hooks, one machine and one harness at a time (Claude, Codex, agy) | Tool calls, hand-offs, approvals and failures as real events |
| P3 Correlation | Agent ↔ process ↔ machine ↔ worktree links, each tagged with how it is known | Select an agent and see its compute, or the reverse |

### Track 2: the new interface (Alpha)

| Step | What | Result |
|---|---|---|
| P4 Option D | Rebuild the page as Option D with the Tree \| Ring bottom panel, driven by real events from P1–P3. The numbered column of agent ports is titled **"Agent Activity"** (owner, 2026-12-06; it was "Event bus"). Width tiers for the Duo (folded, and unfolded in both orientations). | The ops center, animating only on real events |
| P4a Focused views | One route per area: `/view/machines`, `/view/pipeline`, `/view/graph`, `/view/terminal`, `/view/accounts` (agreed with the iOS plan's D13; `/view/conversations` was dropped with the conversation picker). Each route has no top navigation of its own, since the app's tabs provide it, and a same-origin link to another route switches tabs in the app. They also work as wallboard pages. In the iOS spike, the content area inside the tabs measured **382x562 pt folded** (the tabs sit in the side bar) and **669x786 pt unfolded portrait** (bottom tab bar). Each view must fit those sizes. | Each area on its own screen, no long scrolling |
| P4b Accounts and usage | One panel for Claude, ChatGPT/Codex and agy accounts, usage and limits, plus context use per session (Part 3, E-A1 to E-A5). | Header chip plus the full panel |
| P5 Access and replay | HTTPS through `tailscale serve` (never Funnel), replay scrubber, alerts | Phone access anywhere on the tailnet; post-mortems |

### Track 3: the terminal (Alpha first)

| Step | What | Result |
|---|---|---|
| T0 | Decisions and read-only inventory | Nothing changes |
| T1 | HTTPS origin (shared with P5) | Secure context for passkeys and `wss://` |
| T2 | The terminal gateway on its own origin, owner-only, passkey pairing, kill switch, audit. Continuity-style xterm terminal. (The conversation picker that was planned here is dropped.) | A Alpha shell in the dashboard |
| T3 | Machine shells over SSH from the Alpha, with tmux persistence and the Duo key bar | Shells on every machine via the Alpha |
| T3b | **Terminal agents** on each machine, which dial out, are off by default and are enabled one machine at a time. The machine picker shows both routes. | Direct shells, with the Alpha route as fallback |
| T4 to T6 | Watching agent panes (read-only), then take-control with a lease, then PWA polish | Later, each with its own approval |

### Track 4: the Delta migration

Starts only after Tracks 1–3 are final, as you ordered.
- Move the hub, the event store and the terminal broker to the Delta under systemd.
- Agents switch to the stable server name.
- The lab SSH keys and the SSH fallback stay on the Alpha.
- The Alpha hub stays installed until the Delta has run cleanly for a week.

### Track 5: the iOS app (built in parallel, pointed at the Delta)

- **Now:** the app shell (Duo-first, signed like the Continuity app), 5 native tabs and a test of side-bar placement on the Duo. A local or test server URL is used only for development.
- **After P4a:** each tab loads its focused view.
- **After T2 and E35:** the Face ID device key for terminal sign-in.
- **After the Delta migration:** the production build points at the Delta's stable name for the first time.

## Decisions still open, with my recommendations

Grouped by when each is needed. Where I recommend nothing, the choice is yours.

**Before Track 1 starts**

| # | Decision | Recommendation |
|---|---|---|
| D16 / D43 | Timing: start P0 and T0 now, or wait for your current project | Your call (both are read-only or low-risk) |
| D1 | Version control | `git init` in place first; no remote push |
| D13 | Inferred statuses | Mark "≈" |
| D27 | Hourly snapshot | Re-register it for 5 machines |
| D23 | Echo's role text | Your call |

**Before P1–P3 (data)**

| # | Decision | Recommendation |
|---|---|---|
| D3, D4 | Collector language and transport | Python; SSH pull first |
| D17–D19 | Resident collector, restricted key, tailnet aliases | All five after E6; yes; new aliases |
| D21, D22 | Storage and browser transport | SQLite; SSE |
| D6, D7 | Observer hooks; `LAB_*` identity | Opt-in, one machine at a time; adopt |
| D8, D9 | Content capture; retention | Metadata + redacted commands; defaults |

**Before P4 (interface)**

| # | Decision | Recommendation |
|---|---|---|
| D10, D11 | Front-end stack; 3D | Vanilla + vendored libraries; 3D off by default |
| D14 | Classic page for 5 machines | Your call |
| D-A1 to D-A5 | Accounts panel | Masked email; passive Codex limits first; hub first; 5/30 min; header chip + panel |

**Before the terminal (T1–T3b)**

| # | Decision | Recommendation |
|---|---|---|
| D15 / D46 | HTTPS through `tailscale serve`; what happens to `--lan` | Serve; the `--lan` end state is your call |
| D28, D30, D44 | Arcane's role; separate terminal origin | Reuse parts (d); a separate origin; terminal-only features stay there |
| D31, D33, D34 | Hub-to-machine transport; gateway user; authorization | Dedicated key; dedicated user; passkeys |
| D35, D51, D53 | Persistence and session rules | tmux on targets; lifecycle as proposed; one controlling device |
| D40, D41, D54 | Terminal stack and defaults | The Continuity xterm 6 set; WebSocket; defaults as proposed |
| D48 | Destructive-command confirmation in machine shells | (c) as proposed (no command gate in machine shells) |
| D50 | Your own full-shell keys on the hub | Your call |
| D55–D58 | Stable name; agent auth; enablement; runtime | The stable name; end-to-end passkey; off by default, one at a time; decide after E19/E31 |
| D29 | The planned terminal-confirmation demo | Present the gate as convenience, not security; loopback bind first |

**Later (T4–T6)**

| # | Decision | Recommendation |
|---|---|---|
| D32, D36, D45, D47 | Agent observation and write path | Observer key; control mode; staged write path; metadata + redacted |
| D37, D38 | Take-control model; recording | 5-minute lease; metadata always, recording opt-in |
| D39, D42, D49 | Picker scope; phone delivery; non-terminal agents | Live sessions only; Safari then PWA; as proposed |

The full option lists are in Part 1 §15, Part 2 §10 (private) and Part 3 §6.

## What I need from you to begin

1. **Timing (D16/D43):** start P0 + T0 now, or wait for your current project.
2. **The planned demo (D29):** whether you want the loopback-bind fix before the demo.
3. Either approve the recommendations above in bulk, or name the ones you want to change.
