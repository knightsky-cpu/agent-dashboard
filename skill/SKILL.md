---
name: agent-dashboard
description: Build, publish, serve live and keep refreshing a cyberpunk network-diagram dashboard of the person's machines and the agents running on each, with CPU, memory and live agent-process readings, a read-only feed of this conversation, and a phone link over the same Wi-Fi. Use when the user says "agent dashboard", "make me an agent dashboard", "show my machines and agents", "lab network dashboard", or asks for a network diagram or activity board of their agent lanes, sessions or workers per machine, in any project or conversation.
---

# Agent dashboard

A one-page network diagram. A switch at the top links to one hub per machine, and every agent is a node on that machine's circuit trace.

- **Each machine card (hub)** shows CPU, GPU and memory bars, its agent counts and its count of agent processes. Clicking it folds or unfolds that machine's agent cards.
  - **CPU bar (2026-12-05):** live use over the probe's 1.5-second window, with the load average as the line under it. A probe without `sys` falls back to load divided by cores.
  - **GPU bar:** use % where the driver reports it (Apple through `ioreg`, AMD through sysfs, NVIDIA through `nvidia-smi`). Intel integrated graphics report only their clock without root, so the bar shows the clock against its maximum.
  - **Details (tap):** a bar per core; CPU model, clock and temperature (Linux only); each GPU's use, memory, temperature and power where reported; a memory breakdown; swap; disk; network in and out; uptime. Each machine remembers whether its panel is open, and a tap inside the panel never folds the machine.
- **Each agent card** shows its name, kind, status, task title, a short description and its running process (tool, state, uptime, CPU, memory), or "no process now". Clicking a card pops it out at 125% above the others, with the full description and a process panel. One card is open at a time; Escape or a second click closes it.
- **Live badges (live page only):** each card's badge and the counts come from the machine, not the records:
  - **busy:** working now. "in review" stays when the record says review.
  - **waiting:** waiting for an answer.
  - **idle:** running but quiet.
  - **not running:** no process. A Codex lane with no process reads idle, because Codex lanes run one turn at a time.

  The probe reads each tool its own way:
  - **Claude:** its session register's state.
  - **agy:** at least 5 lines in its own log in the last 3 minutes. Only the line timestamps are read.
  - **Codex:** its session log written in the last 3 minutes.
  - **agy and Codex, either signal missing:** at least 5% CPU across the agent's process tree, which catches long, quiet test runs.

  Where nothing can be measured, the record's status stays: snapshots, `match:false` cards, or a process that reports no activity. Titles and descriptions always come from the records.
- **"Not in records" node:** running agent processes that no record names collect in a dashed node. It doubles as a leftover-process check.
- **Conversation panel (live page only):** a read-only feed of this conversation, newest at the top. It shows the person's messages, including ones sent mid-task, Claude's replies, Claude's questions and the person's answers. The panel folds, and each message pops out like an agent card.

Every build makes two outputs from one template:
- **The published page** (a private Artifact): a snapshot the person can open anywhere, refreshed on the hour by a scheduled task. It never carries the conversation feed.
- **The live server** (`scripts/live.py`): runs on this computer, re-probes every 15 seconds and updates in place. By default it serves the local network behind a private key, so the person's phone can open it from a QR code.

The look is the owner's approved default (2026-12-04, the "Lab network" dashboard, with that day's refinements). Keep it every time unless the person asks for a change.

## Defaults (use unless the person says otherwise)

- **Look:**
  - The ground is matte black (#0b0b0b) with a faint 32px grid and no glow (owner, 2026-12-05; it was near-black #04050c with a blue glow at the top). Cards keep their navy tint.
  - Machine neons, in order: cyan #00e5ff, magenta #ff2bd6, lime #a6ff00, violet #9d7bff, coral #ff5a6e, mint #00ffa3.
  - Status colours: busy is the machine's colour, in review is amber #ffd21f, waiting is orange #ff7a2f, idle is grey #5d678f. A bar at 90% or more turns orange.
  - Fonts: Chakra Petch for names and figures, IBM Plex Sans for text.
  - Node shapes: a circle for Claude, a hexagon for Codex, a diamond for agy.
  - White packets flow only along the backbone and each machine's trunk, slowly. Branches are lit but static. Motion pauses when the page is hidden and stops under reduced motion. This keeps the browser's graphics cost low.
  - All of this lives in `assets/template.html`. Never restyle it per build; change only the data.
  - **Phone rendering (fixed 2026-12-05):** the template's head carries `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`, and `html` sets `-webkit-text-size-adjust:100%`. Both must stay. The live server sends the template without the artifact wrapper's viewport tag. Without that tag, every iPhone browser (Safari, Firefox and Chrome all use WebKit on iOS) lays the page out at desktop width and auto-enlarges text. It then recalculates the enlargement when the toolbar collapses on scroll, so an expanded conversation card suddenly shrinks to small text. Desktop browsers never show this, so check it on a real iPhone.
- **Layout:**
  - A title strip: "N agents on <network phrase>", with Live (or Snapshot) and the time, then the totals. The strip is a wrapping flex row (fixed 2026-12-05): the title block has a 22em basis and the totals take only what is left, so when both don't fit, as on a tablet in portrait at about 820px, the totals drop below the title. Never make it a two-column grid with an `auto` totals column: between the phone and laptop breakpoints the totals keep their full row width and squeeze the title to one word per line.
  - The switch node, then machine columns side by side on a laptop, stacked below about 1180px. Agent cards sit two to a row with the trace between them, one to a row on a phone.
  - **Four machines (owner's choice, 2026-12-05):** above 1180px they sit two by two (`.cols[data-n="4"]`), with three agent cards to a row so cards stay the usual size. The backbone runs down the gap between the first row's columns and across above the second row. At 1180px and below nothing changes: machines stack one above the next on tablets and phones.
  - On the live page only, an "Open on phone" button on this computer and the conversation panel below the legend.
- **Refresh schedule (published page):** every hour on the hour from 07:00 to 21:00 local time, cron `0 7-21 * * *`. After 21:00 the page stays static and says when the 07:00 refresh is due. The window is set in `dashboard.json` as `"window": [7, 21]`.
- **Live server:** on by default, serving the local network with a key, re-probing every 15 seconds, with the conversation feed on.
- **Folder:** `~/agent-dashboard/<name>/` (the owner's choice, 2026-12-04), mode 700, never inside a project checkout and never a scratchpad.
- **Source of truth:**
  - Agents come from the records this conversation keeps: coordinator reports, sessions it started, lane plans and the person's words. Never invent agents.
  - Metrics and processes are read-only readings.
  - The page's source line says so.

## Build it

1. **Find the agents.** Gather every machine and agent from the conversation's records. If they do not say which machines exist or what runs where, ask the person once.
   - Each agent needs:
     - `name`;
     - `kind`: coord, merge, plan, build, codex, agy, verify, agent, subagent or human (or a `kindLabel`);
     - `status`: busy, review, wait or idle;
     - `title`: a few words;
     - `desc`: one or two plain sentences.
2. **Create the folder:** `python3 -I ~/.claude/skills/agent-dashboard/scripts/new_dashboard.py <name> --title "<Title>"`.
   - It makes `~/agent-dashboard/<name>/` (mode 700) and a starter `dashboard.json` with this computer as the first machine.
   - It also writes a `chat` entry pointed at this conversation's transcript, found through the session register and never `*.key`. Pass `--no-chat` to leave the feed off.
   - It refuses to overwrite an existing `dashboard.json`.
3. **Fill in `dashboard.json`:** the machines and agents, the `network` names (`name`, `sub`, `phrase`) and the `source` line.
   - `host`: `local`, an ssh alias the person already uses (never add one), or `none` to skip readings.
   - `color` per machine is optional.
   - `match` per agent is optional: a string or list a process label starts with. Labels are the Claude session name, the tmux session name or the working folder's name, compared lowercase on letters and digits. Set `"match": false` for an agent with no process of its own (for example a merger inside a coordinator's session).
   - Keep hostnames, IP addresses and secrets out of every text field.
4. **Take the snapshot:** `python3 -I ~/.claude/skills/agent-dashboard/scripts/snapshot.py <folder>`.
   - It runs `scripts/probe.py` on each machine in parallel, locally or piped over `ssh -o BatchMode=yes` with one reused connection per host.
   - The probe only reads: load, memory, `ps`, each agent process's working folder, `tmux list-panes`, and the Claude session register.
   - It reports claude, codex and agy processes by tool, label, state, uptime, CPU and memory. It never reports command lines, paths or the user name, and never signals anything.
   - CPU is live: each process's CPU time is read twice, 1.5 seconds apart, and the figure is the share of one core used in between (from `/proc` on Linux, from `ps` cumulative time on macOS). It is never ps's lifetime average.
   - An agent's CPU and memory cover its whole process tree: the agent plus everything it started (tests, tools, servers), each process counted once under its topmost agent. The process panel shows that count. A process that detached from its agent is not counted.
   - The probe also reports `sys`, the detail readings, all read-only and without root: per-core and total CPU ticks over the same 1.5 seconds; the CPU model, clock and temperature (hwmon `k10temp` or `coretemp`); GPUs; memory breakdown; swap; disk; network bytes over the same window (physical interfaces only); and uptime. Anything unreadable is left out, and a failure there never breaks the metrics.
   - A machine that does not answer shows "no metrics".
5. **Build:** `python3 -I ~/.claude/skills/agent-dashboard/scripts/build.py <folder>`. It prints `built`. It drops `chat`, so the published page never carries the feed or its file path.
6. **Publish** with the Artifact tool: `file_path` set to the built page, the title from `dashboard.json`, icon `network`, and a one-sentence description naming the machines. Keep the URL.
7. **Schedule the refresh** with `mcp__scheduled-tasks__create_scheduled_task`. Use cron `0 7-21 * * *` (or the person's window) and a task id like `<name>-dashboard-refresh`, with the prompt below filled in.
   - Tell the person that runs happen only while the app is open and the computer is awake, and may start up to about 15 minutes late.
   - Tell them to press "Run now" once to pre-approve the task's tools.
8. **Start the live server:**
   - Register it: `python3 -I ~/.claude/skills/agent-dashboard/scripts/add_live_server.py <project dir> <folder>`. This adds or updates the entry `agent-dashboard-<name>` in the project's `.claude/launch.json`, keeping every other entry. It picks the first free port from 8790 and adds `--lan`; pass `--local-only` to keep it on this computer.
   - Start it with `preview_start` and that name, never from a shell.
   - Open `http://127.0.0.1:<port>/?k=<key>` in the browser pane. The key is in `<folder>/.live-key`, mode 600, made once. Then check for console errors.
   - Tell the person:
     - they can open the same link in their own browser on this computer;
     - **Open on phone** shows a QR code of the phone link, served only to this computer, and they scan it with the phone's camera on the same Wi-Fi;
     - the first phone visit may make macOS ask whether Python may accept incoming connections, which only they can answer;
     - the server keeps running while the app is open and the computer is awake (on power, a closed lid is fine if their own keep-awake setting allows it);
     - the browser tab does not need to stay open.
   - Never paste the key into chat, docs or logs.
   - The server serves only `/`, `/live.json`, `/chat.json` and `/phone.json`. It refuses any request without the key or addressed to another host name.
9. **Look once** at the live page, at a phone width, at a tablet portrait width (about 820px) and at about 1440px. Fix once if anything collides. Confirm the served page still carries the viewport tag. A desktop browser at phone width cannot show iOS text enlarging, so if the person reports text changing size on their iPhone, check that tag first.
   - When the browser pane cannot resize the page (it shows local files only as snapshots), render a key-free copy with `build.render` from `live.json` into the scratchpad and screenshot it with a headless Chromium already on the computer (for example Playwright's cached `chrome-headless-shell`, `--headless --window-size=W,H --screenshot=...`). Never put the key in a browser address or a file.
   - An open dashboard tab keeps the layout it loaded with and only refreshes its data, so after a template change, tell the person to reload.
10. **Keep it current.** Whenever the conversation learns that an agent started, changed task, passed review, waited or stopped, update that agent in `dashboard.json`. The live page shows it within 15 seconds, and the published page at the next hourly run.
   - Stop the live server with `preview_stop` only when the person asks.

## From a terminal: agent-dash

`scripts/agent-dash` runs the live server without the Claude app. The owner's shell has `alias agent-dash=~/.claude/skills/agent-dashboard/scripts/agent-dash` (added to `~/.zshrc` on 2026-12-04).
- `agent-dash --up [name]`: stops any dashboard server already listening on the port (this skill's `live.py` only), starts a fresh one in the background (port 8790, or `AGENT_DASH_PORT`, with `--lan` and the key), then opens the dashboard in the default browser with the phone QR code showing (`#phone`). If something that is not a dashboard server holds the port, it refuses and touches nothing.
- `agent-dash --down [name]`: stops the dashboard server on the port, whoever started it (the owner's choice, 2026-12-04), and removes its run files. Only this skill's `live.py` is ever stopped. `AGENT_DASH_NO_OPEN=1` skips opening the browser.
- `agent-dash --status [name]`.
- `name` is a folder under `~/agent-dashboard` (default `lab-network`). The key is never printed.

## Scheduled task prompt (fill in the brackets)

```
Refresh the "<title>" agent dashboard. Narrow, mechanical refresh; do only these steps.
Folder: <absolute folder>. Artifact URL: <url>.
1. Metrics and processes: run `python3 -I ~/.claude/skills/agent-dashboard/scripts/snapshot.py <folder>` (limit 120 s). Read-only; a machine that does not answer is left as "no metrics".
2. Agents (optional, read-only): if the session-management tools are available (ToolSearch: mcp__ccd_session_mgmt__get_session, mcp__ccd_session_mgmt__list_events), read the latest reports of <session names and ids>. Where a report plainly says an agent's state changed, edit only that agent's status (busy, review, wait, idle), title (a few words) and desc (one or two plain sentences) in dashboard.json, keeping any "match" as it is; add an agent only when a report names a new running one, and remove one only when a report says it stopped. Otherwise leave dashboard.json as it is. Never guess.
3. Build: run `python3 -I ~/.claude/skills/agent-dashboard/scripts/build.py <folder>`; check it prints "built".
4. Publish: read the artifact first (Artifact tool, action "read", the URL), then publish with action "publish", file_path the built page's absolute path, and url the artifact URL. Do not pass icon, capabilities or pin.
Limits: never message any session; never run git, tests, apps or any ssh other than inside snapshot.py; never stop or signal any process; never write outside the folder; never read .env or .live-key; never edit the skill's scripts or template; no hostnames, IPs or paths in dashboard.json text; no emoji.
Finish with one line: snapshot time, machines that answered, agents changed.
```

## Files

- `assets/template.html`: the page, used for both outputs.
- `scripts/new_dashboard.py`: makes the folder and the starter `dashboard.json`, with the chat feed pointed at this conversation.
- `scripts/probe.py`: the read-only reading of one machine.
- `scripts/snapshot.py`: runs the probe on every machine and writes `metrics.json`.
- `scripts/build.py`: writes the published page, never with the feed.
- `scripts/live.py`: the live server, with the key, the host check, the phone QR link and the feed.
- `scripts/chat.py`: reads this conversation's transcript, keeping messages, replies, questions and answers only.
- `scripts/add_live_server.py`: registers the live server with the preview tool.

## Changing the look

Edit `assets/template.html` only when the person asks for a change to the dashboard's style, and only after showing them. The six-line plan comment at the top of its `<style>` records the idea. Every dashboard built after that uses the new look.
