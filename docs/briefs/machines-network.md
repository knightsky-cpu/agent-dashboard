# Brief: the Machines telemetry tab and the Network page (lanes MV, HV, PG, BT)

The owner picked option D for both pages in the 2026-12-08 workshop. They are:
- **Machines D:** a telemetry console with machine tabs, a btop button, arc gauges for CPU, GPU and memory, a performance chart, network flow, thermal, storage, power, per-core load and system health.
  - The performance chart is three 3D ribbon lanes: CPU, GPU and disk I/O, each on its own lane.
  - The network flow is the original flat particle wave, not the 3D dot field.
- **Network D:** an animated scene with the router in the middle and the machines around it. It shows LAN lines and tailnet arcs (direct in cyan, relayed in orange) with a LAN / Tailnet / Both switch.
  - Behind it, a full-window "spacetime fabric" grid has gravity wells under the router and each machine, and ripples.
  - Panels are translucent: throughput; peers; latency, jitter and loss; latency history as stacked 3D ribbons; traffic as 3D columns; tailnet health.

The workshop canvas is the visual reference. The lead shares screenshots with PG on request.

**The owner's scope:**
- Collect Tailscale data and machine vitals.
- **Do not collect** process trees, model servers, listening ports or containers.
- The owner approved the route `/view/network` (AGENTS.md §7, 2026-12-08).

**Base:** `main` at the commit that adds this brief.

| Lane | Files | Builder | Reviewer |
|---|---|---|---|
| MV · machine vitals | `skill/scripts/{probe,collector}.py`, their tests | Codex on Bravo | agy on Bravo, security |
| HV · hub vitals and tailnet | `skill/scripts/{hub_store,hub_pull,live,presence,snapshot,ops_routes}.py`, their tests | Codex on Bravo | agy on Bravo, security |
| PG · pages | `skill/assets/ops/**`, `tests/js/ops-*`, and the boot-list tests in `tests/test_ops_routes.py` | Codex on Charlie | agy on Charlie |
| BT · btop deep link | `terminal/web/**`, `tests/js/terminal-*` | the lead's Claude agents (AGENTS.md §1) | agy on Charlie, security |

**Rules for every lane:**
- AGENTS.md §2, §3 and §5: RED first for every behaviour; nothing personal; Python 3.9 syntax.
- **Test addresses:** use only `203.0.113.x`, `198.51.100.x` or `192.0.2.x`. The pre-push hook blocks the CGNAT range (`100.64/10`) and `192.168.x.x`.
- **Builders never read real data.** Never run the real probe, collector, `tailscale`, `ping`, `nvidia-smi` or any account command. Tests use patched readers and invented outputs only.
- Report to `.tmp/<lane>/report-<lane>1.md` and repeat it as your final message.

## The data contract (shared by every lane; do not change it without the lead)

### `host.vitals`: a new collector event, about every 2 s

`data` is one object. Every field is optional, and a missing or unreadable reading is `null` or absent, never a made-up number. Only numbers, booleans and the enums below appear: **no free text, names, addresses, mount points, interface names or hardware model strings.**

```
{ "v": 1,
  "cpu":   { "pct": 0-100, "cores": [0-100, ...] (at most 256), "mhz": int|null },
  "mem":   { "used": int bytes, "total": int bytes, "pressure": "normal"|"warn"|"critical"|null,
             "swap_used": int bytes, "swap_total": int bytes },
  "disk":  { "used": int bytes, "total": int bytes, "read_bps": int, "write_bps": int },
  "net":   { "rx_bps": int, "tx_bps": int },
  "temp":  { "cpu_c": number|null, "gpu_c": number|null, "fans_rpm": [int, ...] (at most 8) },
  "gpu":   { "kind": "nvidia"|"amd"|"none", "util_pct": int|null, "vram_used": int|null, "vram_total": int|null },
  "power": { "w": number|null, "source": "gpu"|"package"|"battery"|null },
  "battery": { "pct": 0-100, "charging": bool } | null,
  "gw_ms": number|null,
  "uptime_s": int,
  "load": [n, n, n] }
```

- **Disk** covers the root file system only.
- **Network** is the sum of the physical interfaces, leaving out loopback and tunnel interfaces, as the probe's `NET_SKIP` does today.
- **`gw_ms`** is a ping to the machine's default gateway: the LAN router.
- **`power`** comes from:
  - the NVIDIA board power (`nvidia-smi`);
  - the AMD `hwmon` `power1_average` or `power1_input`;
  - the battery discharge rate, when on battery.

  Otherwise it is `null`. Linux RAPL is root-only, so it is not used.

### The `network.tailnet` object in `/live.json`

`/live.json` already has a top-level `network` key, from `presence.payload()`. HV adds `network.tailnet`, refreshed by the hub:

```
{ "at": epoch, "funnel_off": bool, "serve_tailnet_only": bool,
  "health": [ "<sanitised warning>", ... ] (at most 8, each at most 120 chars),
  "netcheck": { "udp": bool|null, "nat": "easy"|"hard"|"unknown", "relays": [ { "label": "Relay 1", "ms": number }, ... ] (at most 3, nearest first) },
  "peers": [ { "machine": "<lab machine id>", "online": bool, "last_seen": epoch|null,
               "path": "direct"|"relay"|"none", "relay": "Relay N"|null, "ms": number|null,
               "rx_bps": int, "tx_bps": int, "key_expiry_days": int|null, "version": "<=16 chars"|null } ] }
```

- **Only configured lab machines appear.** Every other peer is dropped.
- **No IP addresses, endpoints or tailnet names.** Relay regions are replaced by stable labels: "Relay 1", "Relay 2", "Relay 3", and so on.
- **Health strings** pass the address-free check, or become "health warning".

## Lane MV · machine vitals (Bravo)

- **The new event.** `collector.py` emits `host.vitals` every `vitals_interval` seconds:
  - default 2, allowed range 1 to 60;
  - from its own timer, beside the 15 s `host.sample`, which is unchanged;
  - `DATA_KEYS["host.vitals"]` and `_clean_data` enforce the contract exactly: types, ranges and list caps. Drop any field that fails; never pass strings except the enums.
- **The probe.** `probe.py` gains a cheap `vitals(darwin)` reader, reusing what `metrics_*` and `system_detail` already read.
  - **Linux:**
    - `/proc/stat` per core, using deltas between calls;
    - `/proc/pressure/memory` for pressure;
    - `/proc/meminfo`, `/proc/diskstats` and `/proc/net/dev`;
    - `hwmon` for temperatures, fans and AMD power;
    - `/sys/class/power_supply` for the battery;
    - `/proc/uptime`.
  - **macOS:**
    - the `host_processor_info` and `host_statistics64` Mach calls through `ctypes`, and `sysctl`;
    - the battery from `pmset -g batt`, at most every 30 s.
  - **Cost:**
    - Spawn no subprocess more often than every 10 s; that covers `nvidia-smi`, `ping` and `pmset`.
    - Cache slow readings between ticks.
    - The whole vitals tick must stay cheap. Measure the reader's cost in a test with patched readers, and report it.
- **The gateway ping.** Find the default gateway from `/proc/net/route` on Linux, or `route -n get default` on macOS (at most every 60 s). Then run one `ping -c 1 -W 1`, at most every 10 s. Never print or store the address; only `gw_ms` leaves.
- **Tests.** Every contract field and its failure path, on both OS paths, with patched readers. A sample that fails validation is dropped, never sent half-cleaned.

## Lane HV · hub vitals and tailnet (Bravo)

- **Vitals at the hub.**
  - `hub_store` accepts `host.vitals` with the same contract checks as the collector.
  - It keeps only the newest 150 per host, in memory: about 5 minutes. They are not written to the long-term history.
  - Each one goes out on `/events` as it arrives, as other events do. `/snapshot` includes the newest 150 per host, so a page that opens late can draw its 60 s charts at once.
- **A new `tailnet.py` module**, polled by the hub's existing loop:
  - `tailscale status --json` every 5 s;
  - `tailscale netcheck` (its JSON form if available) every 5 minutes;
  - `tailscale ping -c 1 --timeout 2s` to each lab peer, one at a time, every 30 s in total;
  - `tailscale serve status --json` and the Funnel state every 60 s.
  - It builds `network.tailnet` per the contract, mapping peers to lab machines through the existing machine configuration (as `presence.py` does).
  - It derives `rx_bps` and `tx_bps` from `RxBytes` and `TxBytes` deltas.
  - It never runs `tailscale` with any argument outside this list, and never with `--json` output going anywhere but the parser.
- **The route.** Add `network` to `ops_routes.AREAS`. Only that route is added: GET, behind the existing Host and key checks.
- **Tests.** Invented `tailscale` outputs for:
  - direct, relayed and offline peers;
  - an unknown peer, which is dropped;
  - health text that holds an address, which is replaced;
  - Funnel on, which sets `funnel_off: false`;
  - a missing binary, which gives `network.tailnet: null`.
  The route is covered by the existing route tests.

## Lane PG · pages (Charlie)

- **The store.** The page store keeps a per-host series of `host.vitals`, the last 150, fed from `/snapshot` and then from `/events`, plus `network.tailnet` from `/live.json`.
- **Machines.** `/view/machines` gets a header switch, **Overview | Telemetry**. Overview is today's view, unchanged. Telemetry is Machines D:
  - the machine tabs and a **btop ↗** button;
  - the CPU, GPU and memory gauges;
  - the three 3D ribbon lanes, CPU, GPU and disk I/O, over the last 60 s;
  - the original particle-wave network flow, with ↓ and ↑ rates and `gw_ms` shown as "ms to router";
  - thermal, storage, power, per-core load, and health with the load averages and uptime.
  - Honest gaps: "no sensor access", "no power reading" or "—", never a zero that was not measured.
- **Network.** `/view/network` is Network D:
  - the scene of router and machines, with LAN lines and tailnet arcs, and the LAN / Tailnet / Both switch;
  - the full-window spacetime fabric with wells and ripples;
  - the translucent panels.
  - A machine is drawn on the LAN when its `gw_ms` is present and its tailnet path to the hub is `direct`. Otherwise it is drawn off the LAN, with its tailnet arc only.
  - Router latency is the median of the machines' `gw_ms`.
- **The btop button.** It opens the terminal origin, the same origin `/view/terminal` links to, at `#open=<machine>&run=btop`.
- **Links.** Add `network` to the header links (`tiers.js` `AREAS`) and to the view plans (`views.js`).
- **Motion.** The animation runs at 5 frames a second at most. It pauses when the page is hidden. It respects `prefers-reduced-motion`, which gives a static fabric and no particles.
- **Sizes.** The page must work at 786×669 (the Duo landscape), 669×951, 382×562 and 1440×900. On narrow screens the panels stack.
- **The bar.** The page bar applies (AGENTS.md §9), and the lead checks every size visually before merge.

## Lane BT · btop deep link (Alpha, the lead's Claude agents)

- On load, the terminal page reads `location.hash` for `open=<machine>&run=<command>`.
- `run` accepts only the allow-list `{"btop"}`, and `machine` must be a machine the hub lists. Anything else is ignored.
- After sign-in, the page opens a new shell tab on that machine. When it connects, it sends `btop` followed by Enter, once.
- The hash is cleared at once with `history.replaceState`, so a reload never runs the command again.
- No gateway change.
- Tests cover:
  - the allow-list;
  - an unknown machine;
  - signed out, then signing in;
  - running once;
  - clearing the hash;
  - a hostile hash (`run=rm`, encoded characters, several `run` values).
