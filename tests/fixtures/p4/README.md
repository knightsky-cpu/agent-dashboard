# P4 fixtures (synthetic)

Every value here is invented: machines `alpha` to `echo`, labels like `lane-1`, `host` always `example-host`, made-up numbers. Regenerate with `python3 -I tests/fixtures/p4/make_fixtures.py` (deterministic; edit the generator, not the JSON). Shapes follow the committed P1 contract (P1 design §3, §4, §7 at main 37e50ad). Wall clock base `B`: 2026-12-06 10:00 UTC. Event `i`: collector events have `ts = B + 5 i` and `ts_ingest = ts + 1.25`; hub events have `ts = ts_ingest = B + 5 i + 1.25`. `ts_ingest` never decreases with `id`.

## Files

| File | Shape |
|---|---|
| `live-basic.json` | A `/live.json` body: `{updated, metrics: {taken, <machine id>: sane(probe)}, machines, network, source}`. Metrics procs have **no** `pids`. Machines **never** carry a `collector` block (P1 §7); they still carry `host`, which the page never renders. |
| `live-empty.json` | Same shape with `machines: []` and only `taken` in `metrics`. |
| `live-bad.json` | `machines` is an object, not an array (the store must ignore the body). |
| `snapshot-basic.json` | A `/snapshot` body (P1 §7): `{last_id, store_id, hosts: {<host_id>: {machine_id, last_seq, stale, stale_since, offset_s, sample_fresh, latest_sample}}}`. `store_id` is 16 hex. `stale_since` is float epoch seconds or null. `latest_sample` is the `host.sample` **data object** (not an envelope) or null; its `procs[]` carry sorted `pids`. |
| `events-basic.jsonl` | One flat object per line, ids 1..45: the stored envelope in §3 key order (`v, kind, host_id, epoch, boot_id, host_seq, ts, mono, provenance, source, data`) plus `id` and `ts_ingest` (float epoch seconds). This is exactly an SSE `data:` payload and a `/history` item. There is **no** `env` wrapper. |
| `history-basic.json` | A `/history` body: `{events: <the same 45 items>, next: 45}`. |
| `make_fixtures.py` | The generator. |

## Hosts and machines (P1 §7: join hosts to machines through `/snapshot` `machine_id` only)

| host_id | machine_id | Notes |
|---|---|---|
| `alpha` | `alpha` | |
| **`bravo-1`** | **`bravo`** | host_id differs from the machine id (a `collector.host_id` override). Every bravo event has `host_id: "bravo-1"`. |
| `charlie` | `charlie` | Codex host. |
| `delta` | `delta` | |
| `echo` | `echo` | stale |
| **`foxtrot`** | **null** | No enabled machine maps to it; stale, `latest_sample: null`, `sample_fresh: false`. Only `collector.start` and `heartbeat` (ids 41, 45). |

## Machines and agents (14 records, in `live-basic.json`)

| Machine | Agents (kind, record status) | Metrics procs (`act`, `act_basis`, pids in samples) |
|---|---|---|
| alpha, macOS | Coordinator (coord, busy), Planning (plan, busy), Merger (merge, idle), Owner (human, idle, **`match: false`**) | claude `coordinator` busy [4101], `merger` idle [4103], `planning` busy [4102] |
| bravo, Linux | builder-1 (build, busy), builder-2 (build, idle), reviewer-1 (verify, wait) | claude `builder-1` [5201], `builder-2` [5202], `reviewer-1` wait [5203], **`scratch-lane`** [5299] (no record names it) |
| charlie, Linux | lane-1 (codex, busy), lane-2 (codex, review), **lane-3** (codex, idle, no process) | codex `lane-1` busy observed [6301], `lane-2` **busy inferred** (CPU) [6302, 6305], n=2 |
| delta, macOS | agy-reviewer (agy, idle), reviewer-2 (verify, idle, no process) | agy `agy-reviewer` idle [7401] |
| echo, Linux | builder-3 (build, busy), lane-4 (codex, busy) | `{"ok": false, "procs": null}` (did not answer) |

Classic `matchProcs` + the `@pure:status` block on `live-basic.json` give: Owner idle/reported (match:false), lane-2 review/inferred, lane-3 idle/inferred, reviewer-2 off/observed, echo agents keep their record status (reported), `rest` = bravo `scratch-lane` only.

## Snapshot

- `store_id` `5eed0000c0ffee42`; `last_id` 45.
- Stale hosts: `echo` (`stale_since: B + 60.0`, `offset_s: null`, older `latest_sample`: claude `builder-3` [8501], codex `lane-4` [8502]) and `foxtrot` (`stale_since: B + 240.0`, `latest_sample: null`). Both have `sample_fresh: false`.
- alpha, bravo-1, charlie, delta: not stale, fresh; `latest_sample` equals the newest current-epoch `host.sample` data (ids 8, 35, 10, 11), which equals their `live-basic.json` metrics plus `pids`.
- `last_seq` counts the current epoch: alpha 16, bravo-1 3 (new epoch), charlie 15, delta 3, echo 2, foxtrot 2. `offset_s` floats or null.

## Events (ids 1..45)

- Epochs: `<first letter of host_id × 28><nnnn>` (alpha `a…0001` … foxtrot `f…0006`); bravo-1 switches to `b…0012` at the `collector.reset` (id 33) and restarts `host_seq` at 1.
- `host_seq` is an int ≥ 1 and strictly increases per (host_id, epoch); `mono` is a float.
- `source.adapter` per P1 §4: `collector` (collector.start, heartbeat), `sampler` (host.sample, proc.*), `claude-register` (Claude session.*), `codex-rollout` (Codex events and their `adapter.unsupported`, whose `data.adapter` is the same string), `hub` (gap, collector.reset). `source.version` is `"1"`.
- Hub events (`gap` id 26 on alpha `{from_seq: 8, to_seq: 10}`, `collector.reset` id 33 on bravo-1 `{old_epoch, new_epoch}`): `host_seq` null, `mono` null, `ts == ts_ingest`, `source {"adapter": "hub", "version": "1"}`, `provenance` observed, `epoch` the new header epoch.
- `host.sample` ids 8–11 (alpha, bravo-1, charlie, delta) and 35 (bravo-1, new epoch); data has exactly the probe top-level keys and passes `sane()` unchanged.
- **Pid joins:** Claude `session.*` pids 4101, 4102 (alpha), 5201, 5203 (bravo-1) are in that host's `latest_sample.procs[].pids`. Pid 4109 (alpha `lane-9`: `proc.start`, `session.start`, `session.end`, `proc.exit`, ids 28–31) is deliberately in no sample.
- Codex on charlie, session `cccccccc-0000-4000-8000-000000000001`: `proc.start` 6301, `session.start`, three turns (`turn-1` 42000 ms, `turn-2` 61000 ms, `turn-3` 88000 ms), `compaction` (window 2), `adapter.unsupported` (`first line not session_meta`).
- **`token.usage`** (ids 21, 39, 43; `context_window` 200000): `input_tokens` is **cumulative** (41000, 132000, **246000 > window**); `last_input_tokens` is the newest turn (23000, 61000, 88000), always within the window. Context % must use `last_input_tokens`. ids 21 and 43 carry `rate_limits.primary`/`.secondary`; id 39 has none.
- The only `inferred` envelope: id 32, delta `proc.exit` of agy pid 7402.
- `echo` sends only `collector.start` and `heartbeat` (ids 5–6), consistent with it being stale.

## The dev server (`tests/tools/ops_dev_server.py`)

Serves these files on 127.0.0.1, ports 8800–8849, behind the same Host and `--key` (`?k=`) checks as live.py. `--no-collector` makes `/snapshot`, `/history` and `/events` 404. The modelled hub store holds the 45 fixture items at start and gains one replayed item every `--every` seconds: item `n > 45` is line `(n-1) % 45` with `id = n` and `ts`, `ts_ingest`, `mono` moved forward by one fixture span and `host_seq` (and a gap's seqs) by 1000 per loop. `--retain N` models pruning (`min_id` = newest N ids; default keeps all).

- `/history?since=&limit=`: items in `(since, max_id]` with `id ≥ min_id`, at most `limit` (clamped 1–1000); `next` = last id returned, or `since` when empty; a non-integer parameter is 400.
- `/snapshot`: `snapshot-basic.json` with `last_id` = the current max id.
- `/events`: `retry: 3000`, then `id: <n>`, `event: <kind>`, `data: <the flat item>`; `Last-Event-ID` wins over `?since=`; with neither, it starts at the current max id; `: ping` every 15 s; at most 8 clients (503). **Reset** (P1 §7) when `max_id - since > 10000`, `since < min_id - 1` or `since > max_id`: `event: reset`, `id: <max_id>`, `data: {"store_id":"<store_id>"}`, then the stream ends.
