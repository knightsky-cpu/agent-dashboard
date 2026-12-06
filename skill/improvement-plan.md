# Agent dashboard: improvement plan

Written 2026-12-05. **On hold:** the owner wants all of it, but only after finishing their current project. Start nothing until the owner says so.

## Where it stands (2026-12-05)

- Four machines: Alpha, Bravo, Charlie, Delta. The Delta was added today and reads over its `delta` ssh alias, the same way as the Bravo.
- Done today and recorded in the skill's `SKILL.md`: two by two above 1180px, live CPU bar, GPU bar, a Details panel per machine (cores, temperatures, GPU, memory, swap, disk, network, uptime), matte black background.
- The live server runs on the Mac, port 8790, with `--lan` and the key. It was started by an earlier session.
- Files: skill in `~/.claude/skills/agent-dashboard/` (`assets/template.html`, `scripts/live.py`, `scripts/probe.py`, `scripts/snapshot.py`); data in `~/agent-dashboard/lab-network/` (`dashboard.json`, `.live-key`, `.run/`).

## Rules for every phase

- Confirm with the owner before the first edit of a sitting: the skill and the dashboard folder sit outside the Continuitas checkout, and the project's file guard blocks some writes there unless the owner approves.
- `live.py` changes need a server restart. The running server was not started by the session doing the work, so ask the owner each time. The owner can also run `agent-dash --up` themselves.
- Never print, paste or write the key. Never use Tailscale Funnel, which would make the page public; Serve only.
- Keep hostnames, IP addresses and paths out of anything published.
- After template changes, check about 375px, 820px and 1440px. Use a key-free copy and a headless Chromium screenshot, as `SKILL.md` step 9 describes. Then confirm the live page serves the change, and ask the owner to reload and check on the iPhone.
- When the owner confirms a phase, record it in `SKILL.md`.

## Phase 1: phone app and Tailscale (about 3 hours, one restart)

1. **Auto-reload.** `live.json` carries a template version (its modification time and a short hash). The page remembers the version it loaded with and reloads itself when the version changes. Open/folded state already survives a reload through localStorage. Pages opened before this lands need one last manual reload.
2. **HTTPS through Tailscale Serve.**
   - Owner: turn on MagicDNS and HTTPS certificates in the Tailscale admin console, then run `tailscale serve --bg http://127.0.0.1:8790` on the Mac.
   - `live.py`: read this Mac's tailnet name from `tailscale status --json` (`Self.DNSName`) and accept it in the host check. The phone link becomes `https://<mac name>.<tailnet>.ts.net/?k=...`. The key stays.
   - Security: behind Serve every request arrives from 127.0.0.1, so the "this computer only" check on `/phone.json` would pass for any tailnet device. Gate it on Serve's forwarding headers (`Tailscale-User-Login` or `X-Forwarded-For`) instead.
   - Once the owner confirms HTTPS works, offer to drop `--lan`, so the server listens only on 127.0.0.1 and only Serve exposes it.
3. **Home-screen app.**
   - Add an icon in the dashboard's style (served at `/icon.png`), `apple-touch-icon`, `apple-mobile-web-app-capable`, a title, `theme-color` set to matte black, and `/manifest.json`.
   - New routes still require the key. Build the icon and manifest links from `location.search` at load.
   - Owner: open the HTTPS link on the iPhone, Share, Add to Home Screen.
4. **Tailscale health per machine.**
   - `dashboard.json` gets a `tailnet` name per machine.
   - Each refresh, the Mac reads `tailscale status --json`: online, a direct or relayed connection, and when it was last seen. It also pings each machine once, in parallel with a short timeout.
   - Each machine card gets one line, for example "tailnet: direct · 9 ms" or "tailnet: relayed" or "offline".
5. **Works away from home.**
   - Owner, or owner-approved: point the `bravo`, `charlie` and `delta` ssh aliases at their Tailscale names instead of (network detail omitted).
   - Test every probe once from outside the home network (a phone hotspot). The Charlie keeps its single reused connection.
6. **Tailscale SSH, optional.**
   - Owner: `sudo tailscale set --ssh` on each Linux box, plus an ssh access rule in the admin console.
   - Key-based ssh keeps working either way.

## Phase 2: history and timeline (about 3 hours, one restart)

1. **History.**
   - `live.py` keeps a ring buffer per machine of CPU, GPU and memory: every reading for the last hour, then one-minute averages for 24 hours.
   - It saves the buffer to `.run/history.json` every few minutes, so a restart keeps it.
   - New route `/history.json`, behind the key, so `live.json` stays small.
2. **Sparklines** on each machine card: small lines for CPU, GPU and memory, switchable between the last hour and the day. On a phone, they sit inside Details.
3. **Agent timeline.**
   - Each refresh records each agent's live status (busy, waiting, idle, not running), run-length encoded for the day and saved with the history.
   - A thin coloured strip on each agent card shows the day; the open card shows times.

## Phase 3: alerts to the phone (2 to 3 hours, one restart)

1. **Owner setup:**
   - Install ntfy on the Delta (sudo; package or container), listening on the tailnet only, with a long random topic name.
   - Install the ntfy app on the iPhone and subscribe to that topic at the Delta's tailnet address.
   - Keep the topic name out of chat. Put it in a mode-600 file in the dashboard folder, like the key.
2. **`live.py` alert rules,** each with a cool-down (one alert per condition per 30 minutes) and an all-clear message:
   - an agent changes to waiting for an answer;
   - a machine misses two readings in a row;
   - disk at 90% or more;
   - swap at 80% or more;
   - CPU at 90 °C or more, or GPU at 85 °C or more, sustained over two readings.
3. **Owner decides:** the thresholds, and whether to have quiet hours.
4. Messages carry the machine and agent display names only.

## Phase 4: run the server on the Delta (decide later)

- **Why:** the Delta is always on, so the dashboard would not depend on the Alpha being awake.
- **Cost:** 3 to 4 hours.
  - The Mac must allow Remote Login, so the Delta can probe it.
  - The conversation feed reads a transcript on the Mac, so it needs a small sender on the Mac or a pull from the Delta.
  - The server needs a service on the Delta, and `agent-dash` and the skill need updating.
- **Risk:** the most moving parts of any phase, and it partly duplicates what the Alpha already does on power. Ask the owner before planning it in detail.

## Owner's hands-on steps, all phases

- Phase 1: admin console switches, one `tailscale serve` command, Add to Home Screen, the ssh alias change, and optionally Tailscale SSH.
- Phase 3: install ntfy on the Delta, install the iPhone app, pick thresholds.
- Every phase with a restart: say yes to the restart, or run `agent-dash --up` yourself.
