# Track 3 · T2 terminal decisions

Recorded 2026-12-06 from the owner's answers, after the loopback experiments E19, E20, E25 and E26 (each with an independent check). Decision numbers refer to the private terminal design. This file adds to `decisions-t0.md`; where they differ, this file wins.

## Owner decisions

| # | Decision | Owner's choice |
|---|---|---|
| D41 | Gateway runtime | **Go**, on one condition: a Linux PTY pass on the Delta (or another owner-approved Linux host) passes the same tests as E19 (echo latency, 50 MiB flood, UTF-8 split, SIGTERM and reattach, drain on close). If it fails, the gateway is written in Python instead. Adopting Go also needs, each approved by the owner before use: an AGENTS.md change for `go test` and the Go toolchain, a pinned Go version, and the WebSocket library by name, version, source and hash. |
| D58 | Terminal-agent runtime | Same as D41. |
| D7r | Who may revoke a device | Revoking **another** device needs a fresh step-up on the device doing it: a passkey or device-key check with the device's biometric (Touch ID on the iPhone Duo). A device can always revoke itself. The local kill switch and re-bootstrap on the hub still override everything. |
| D59 | Device key wording | The Secure Enclave device key is unlocked by the device's biometric (Touch ID on the iPhone Duo), not specifically Face ID. |
| D60 | Signing in a new Apple device (owner, 2026-12-08) | **Each device pairs once with a code, then signs in with its own passkey and Touch ID.** The owner first asked that a synced Apple passkey sign in any of their Apple devices, then settled it: "i just want the touch id to work, if that means i need to open the safari on my phone enter the code from the mac and setup touch id login on my iphone separately that is fine." So the original design stands: a new device enters a pairing code from a trusted device and registers its own passkey with Touch ID. Sign-in with a synced passkey on a device that never paired is not built; it can be added later on the owner's word. |
| D61 | Terminal page layout (owner, 2026-12-08, after the terminal layout workshop) | **Session Tabs.** One row of tabs, one per open shell, coloured by machine, with a + that opens a machine picker (an existing tmux session or a new one); at most 6. With many tabs open, the row stays one row and the session names shorten. Below 600 pt wide (the folded Duo, either orientation) the tabs fold into one button for the current shell with a list, plus +. The page must fit every Duo position and orientation and the desktop with nothing past the screen edge: the shell reflows to the width. On touch screens a key bar of 8 equal keys (esc, tab, ctrl, alt and the arrows) plus a key that switches to symbols; no key bar on the desktop. The whole page, terminal included, fits the screen in every position and orientation and re-flows when the phone rotates or folds: nothing below the bottom edge either. **It behaves like a real terminal (owner, 2026-12-08: "this is always left out in every terminal build"):** new output keeps the view pinned to the newest line; typing jumps back to the bottom; if the owner scrolls up to read history, the view stays put and a "latest" button appears until they return to the bottom. Every terminal brief and review must test this. The lead's fit check measured 382×562, 562×382, 669×951, 786×669 and 1440×900 with 6 tabs. |

Performance did not decide D41: Go and Python measured the same (sub-millisecond echo, about 13 s per 50 MiB flood through tmux, both bounded by the macOS PTY). Dependencies and deployment did: Go needs one third-party package and has passkey ECDSA in its standard library; Python needs `websockets` and `cryptography`.

## D41 outcome (2026-12-06, afternoon)

**D41 and D58 are Go.** The Linux PTY pass ran on the Delta (E19-Linux): a standard-library Go gateway (about 30 lines of `pty_linux.go`: `/dev/ptmx`, `TIOCSPTLCK`, `TIOCGPTN`), cross-compiled from the Mac to a static binary, passed every E19 criterion: byte-exact output, back-pressure within the window, UTF-8 split in both directions, SIGTERM with 1001 and no orphans, and reattach. Python passed as well; performance does not separate them on Linux either. The owner then approved Go 1.27.4 and `github.com/coder/websocket` v1.8.15 (vendored under `terminal/gateway/vendor/`, pinned in `go.sum`), and the AGENTS.md change for Go. `github.com/creack/pty` is not needed.

## Rules for the gateway build (from the experiments; apply whatever the runtime)

1. Check session validity before acting on **every** WebSocket frame; close a device's sockets at once on revoke or rotation. (E26: input kept flowing after revocation.)
2. Revoking a device also cancels the pairing codes and grants it issued; store the issuer with each code; cap outstanding codes per device. (E25 check: codes outlived their issuer.)
3. Sessions expire and have an idle timeout.
4. Request bodies must be JSON objects; oversized bodies get 413; the cookie parser rejects duplicate names.
5. Logs hold metadata only: the route without its query string, never a key or token.
6. On terminal close, keep reading the PTY until EOF, then close it. (E19: otherwise each closing tmux client stalls every other terminal for about 600 ms.)
7. Coalesce PTY reads; measure gateway CPU during a flood. (E19: about 4-byte reads used a full core.)
8. Set `COLORTERM=truecolor` in the PTY environment.
9. The page calls `new WebglAddon()` with no argument and keeps `customGlyphs` in the Terminal options; decode PTY output as a stream.
10. Byte-exact tests use `stty -opost` (macOS adds stray CR bytes under load).
11. If Go is used: every Go build gets a scratch HOME and redirected caches (Go writes telemetry counters to the real home even with `GOTELEMETRY=off`).
12. Read coalescing (rule 7) is for macOS only. On Linux the PTY has no such cap: a pause after each read cuts throughput sharply (E19-Linux: 433 MiB/s with no pause, 25 MiB/s with a 0.1 ms pause).
13. Reap each terminal's process independently of the PTY reader, close the master within a time limit, signal the whole session or the foreground process group (not only the shell's group), and start the gateway with default signal handling. (E19-Linux: started under `nohup`, a background job kept the PTY slave open and the Go scratch gateway left a zombie for 100 s.)
14. Keep the drain on close (rule 6) everywhere: Linux has no close stall, and the drain costs nothing there. The gateway runs as a service with no controlling tty; it must not run as a background job on a terminal. Catching inherited-ignored SIGTTIN/SIGTTOU can otherwise restart background terminal reads/writes forever under `tostop`. Without kernel containment, such as Linux cgroups, Close is best-effort against a deliberately evasive process tree: it repeats kill-and-rescan until completion or the deadline. Kernel containment is a separate owner decision. On 2026-12-07 the owner accepted best-effort cleanup without cgroups: a deliberately fast group-changing hopper can survive Close, which is a documented limit rather than a defect.

## Still open

- D54 copy behaviour, after the browser copy matrix.
- The browser checklists (Safari, Firefox, Edge) and every phone leg, which need T1.
