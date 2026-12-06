# Track 3 · T0 terminal decisions

Recorded 2026-12-06 from the owner's answers in the Track 3 session. Decision numbers refer to the private terminal design (Part 2, kept out of this repository). This file records the choices only; it is the brief for T1 and T2.

Already decided before T0: shell only (no assistant panel); PTYs on the hub; a dial-out terminal agent per machine plus an SSH-from-hub fallback, behind a machine picker; terminal agents separate from the read-only collector; in-app step-up by a Secure Enclave device key behind Face ID (D59 d), passkeys in Safari and the PWA; the server moves to a Linux host later, so everything stays Linux-portable; the conversation picker is dropped (D39 is void).

## Architecture

| # | Decision | Owner's choice |
|---|---|---|
| D28 | Role of the earlier private terminal project | (d) A new gateway written here. Only general patterns are reused (PTY pump, WebSocket message envelope); no source is copied, and the private project is not cloned. |
| D29 | Its separate confirmation-gate demo | (a) Kept separate and not time-bound. The dashboard terminal neither waits for it nor imports its gate. If it runs, bind to loopback first and present the gate as UX, not security. |
| D30 | Terminal origin | (2) Its own `tailscale serve` HTTPS port, opened as its own page, `frame-ancestors 'none'`. Never Funnel. Cookie and WebAuthn origin rules for shared-host ports apply (exact origin incl. port on every ceremony; only server-minted session IDs; rotate on step-up and pairing; reject duplicates). |
| D44 | Where terminal features render | (a) Only on the terminal origin; the dashboard shows static links only. |
| D46 | `--lan` end state | (b) Bind `--lan` to the tailnet address and loopback only. No terminal route is ever reachable through the dashboard server. |
| D55 | Stable server name | (b) A dedicated Tailscale name that moves with the server, if E30 shows it works with serve and passkeys; otherwise the hub's own name plus one config change per agent at migration. |

## Identity and access

| # | Decision | Owner's choice |
|---|---|---|
| D34 | Terminal authorization | (a) Passkey step-up, `__Host-` cookie, Origin check, single-use ticket per socket; first enrollment by a sudo-gated local bootstrap code; pairing codes for later devices; recovery by local re-bootstrap; revocation view; one kill switch. Device keys (D59 d) sit beside passkeys. |
| D33 | Gateway OS identity | A dedicated OS user. Creating it is a machine change: shown to the owner exactly, and done only on their yes. |
| D31 | Hub-to-machine transport (fallback route) | (b) A dedicated interactive key per machine, `restrict,pty,from=<hub tailnet address>`, used only after step-up. Each `authorized_keys` change needs the owner's yes per machine (T3). |
| D50 | Owner's own full-shell keys on the hub | (a) Left as they are. Accepted: this limits D33's benefit. |
| D56 | Terminal agent authorization | (b) The agent verifies the owner's passkey or device-key assertion end to end, so a compromised server cannot open shells. Fallback if E33 fails: (a) a signed server grant plus a local notification on the Macs. |
| D57 | Terminal agent enablement | All five machines, off by default, enabled locally one machine at a time after E31–E33, as a LaunchAgent or systemd user unit; each install shown to the owner first. |

## Stack and sessions

| # | Decision | Owner's choice |
|---|---|---|
| D40 | Front end | xterm.js 6.0.0, fit 0.11.0, webgl 0.19.0, unicode11 (the owner's desktop terminal set), vendored with SHA-256 pins. WebGL with a DOM fallback, per width tier after E20 and E27. |
| D41 | Transport and gateway runtime | WebSocket, a terminal-only exception to SSE. Runtime decided after E19, leaning Python with one pinned WebSocket library. |
| D58 | Terminal agent runtime | Decided with D41 after E19 and E31. |
| D35 | Persistence | tmux on the target machines. |
| D51 | Dashboard-owned tmux lifecycle | All rules: `lab-term-*` names only; listed on the terminal origin; explicit end; maximum idle about 7 days after a warning; cap about 8 per machine. |
| D53 | Two devices on one shell | (a) One interactive client per session with "take over here", after E22. |
| D54 | UI defaults | The desktop terminal's colours inside, the machine's neon on the frame; 6 terminals per user; width tiers (compact < 600 pt, medium 600–1,000, wide ≥ 1,000) with the Duo key bar; tuned after E20, E21, E27 and E28. |
| D42 | Phone delivery | Safari first (T2–T5), Home Screen PWA in T6. Push off. |
| D48 | Destructive-command confirmation | (c) None in machine shells; the staged composer for agent panes only. |

## Later tiers (direction approved; each tier still needs its own approval)

| # | Decision | Owner's choice |
|---|---|---|
| D32 | Observer credential | A forced-command observer key with pane validation, separate from the collector key; it never writes. |
| D36 | Observe mechanism | tmux control mode, read-only, if E16 passes; `capture-pane` polling as fallback; never `attach -r` or `pipe-pane`. |
| D37 | Take-control | 5-minute renewable lease; staged composer by default; raw mode opt-in, desktop only. |
| D38 | Audit and recording | Metadata always; asciicast opt-in for owner-opened interactive shells only, masked, kept 7 days; never keystrokes, never agent panes. |
| D45 | Write path into agent panes | (b) A forced-command control key and wrapper (literal text and named keys, pane validated); locally the same key over ssh to localhost. |
| D47 | Content capture | (b) Live agent output only to a stepped-up session on the terminal origin, never stored. |
| D49 | Agents without a terminal | (a) View only, plus (c) lanes the owner wants to steer are launched inside tmux. |

## Standing limits for T1 and T2

- Any Tailscale or admin-console change, OS user, `authorized_keys`, SSH config or launchd/systemd change needs the owner's explicit yes, after the exact change is shown.
- No new dependency without the owner's approval by name, version and source (this covers the xterm set above and any WebSocket library).
- Dev servers on 127.0.0.1, ports 8850–8899 only. No public exposure, tunnels or port forwarding.
- Security code goes to the owner and the P1 lead for review before it runs outside scratch.
