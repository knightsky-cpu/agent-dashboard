# Pass S1: the live server's accepted addresses on Linux and over tailscale serve

For: a Codex builder, lane S. Worktree `.worktrees/lane-s`, branch `s1/hosts`, base `main`. `AGENTS.md` applies, including its third exception in section 7 (owner, 2026-12-06). Files you may change: `skill/scripts/live.py` (only `lan_ip`, `tailnet_ip`, a new helper for the Tailscale name, and the lines in `main()` that fill `STATE["hosts"]` and `STATE["phone"]`), and a new `tests/test_live_hosts.py`.

The dashboard server now runs on the Delta (Linux). Two gaps:

1. **`lan_ip()` is macOS-only.** It runs `ipconfig getifaddr en0/en1`, which does not exist on Linux, so on the Delta the server never accepts its Wi-Fi address and every request to it gets 404. Keep the macOS path as it is. Where it finds nothing (Linux), find the primary IPv4 address without sending any packet: a UDP socket `connect()` to a documentation address such as `192.0.2.1` port 9 and `getsockname()`, closed in `finally`. Ignore loopback, link-local and `100.64.0.0/10` (that range is Tailscale's, handled separately). Any error gives `""`.
2. **`tailscale serve` uses a hostname the server does not accept.** The owner's iPhone app accepts only `https://` addresses, so the Delta serves the dashboard with `tailscale serve` at `https://<machine>.<tailnet>.ts.net/`, proxied to `http://127.0.0.1:<port>`. Add a helper that reads this machine's Tailscale DNS name from `tailscale status --json` (`Self.DNSName`, with its trailing dot removed; the same CLI candidates and 5 s timeout as `tailnet_ip`). When `--lan` is on and a name is found, also accept `<name>` and `<name>:443` in `STATE["hosts"]`. Accept only a name that ends in `.ts.net` and matches `[a-z0-9.-]+`; anything else is ignored. The phone link (`STATE["phone"]`) stays as it is.

Nothing else changes: the key check, the Host check itself, ports, binds, routes and the macOS behaviour stay exactly as they are.

Tests (`tests/test_live_hosts.py`, RED first; no real sockets, subprocesses or network: inject or patch `subprocess.run` and `socket.socket`):
- the Linux fallback returns the address from the patched socket, closes it, and returns `""` on error, for loopback, link-local and a `100.x` tailnet address;
- the macOS path still wins when `ipconfig` returns an address;
- the DNS name helper: a valid name gives `name` (trailing dot stripped); bad JSON, a missing `Self`, a name not ending in `.ts.net`, a non-zero exit and a timeout all give `""`;
- `main()`'s host set, driven with patched helpers and without starting a server (factor the host-set building into a small function if that is the cleanest way to test it): with `--lan` it holds the loopback entries, `<lan ip>:<port>`, `<tailnet ip>:<port>`, `<name>` and `<name>:443`; without `--lan` it holds only the loopback entries;
- a request through the real `Handler` (built with `Handler.__new__` and fakes, as the existing hub route tests do) with `Host: <name>` and the key gets 200 on `/live.json`, and with a different `.ts.net` name gets 404.

Verification: the full suites on `python3` and `/usr/bin/python3`, `py_compile` of every script under 3.9, and the JS suite. Report to `.tmp/lane-s/report-s1.md` with the AGENTS.md section 6 template.
