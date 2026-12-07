# P4 design: the Option D page and its focused views

Track 2 · branch `p4/ops` · 2026-12-06. This is the contract every Track 2 pass builds against. Change it only through the Track 2 lead. Aligned with the committed P1 design (main at 37e50ad, §3, §4, §7) and the P1 lead's compatibility report (F1-F16, R3-R13).

## 0. Owner decisions this rests on (2026-12-06)

- **D10:** vanilla ES modules and import maps, no build step, no framework. A library is vendored only after the owner approves it by name, version and source. P4 uses none.
- **D11:** 3D is an optional showcase, off by default and never on the wallboard. P4 builds no 3D.
- **D14:** the classic page keeps its 3+2 layout and is not touched.
- **D44 (a) / D46 (b):** the terminal lives only on its own origin; the dashboard shows static links to it, and no terminal route is ever reachable through the dashboard server.
- **Shipping:** the new page has its own routes, behind the same Host and `?k=` checks, under the P4 owner exception in AGENTS.md §7 (`docs/p4-routes.md`, "Owner exception"). `/` stays the classic page until the owner says otherwise.
- **Fonts:** not vendored yet (needs approval). Font stacks fall back to local fonts: `--disp` and `--text` use `system-ui`, `--mono` uses `ui-monospace, Menlo`. No request leaves the server's origin.

## 1. Files (Track 2 additions; LP2 also wires live.py)

```
skill/assets/ops/index.html        page shell; one template for /ops and every /view/<area>
skill/assets/ops/theme.css         tokens (from the workshop theme, no remote fonts)
skill/assets/ops/chrome.css        layout, width tiers, header, legend, inspector, views
skill/assets/ops/machines.css      one sheet per DOM region: machines, pipeline, panels, dock
skill/assets/ops/pipeline.css
skill/assets/ops/panels.css
skill/assets/ops/dock.css
skill/assets/ops/accounts.css      arrives from p4/accounts (P4b); absent on p4/ops
skill/assets/ops/js/*.js           ES modules (pure ones listed in §4; DOM ones in §5)
skill/scripts/ops_routes.py        route helper that live.py calls (wired in LP2)
docs/p4-routes.md                  the route spec and the granted P4 owner exception
tests/js/ops-*.test.mjs            node --test, no packages
tests/test_ops_routes.py           unittest, Python 3.9, python3 -I
tests/test_ops_wiring.py           LP2 real-handler integration, fake transports, no sockets
tests/fixtures/p4/                 synthetic data only, P1-shaped (see its README)
tests/tools/ops_dev_server.py      dev and test server, 127.0.0.1, ports 8800-8849 only
```

`skill/assets/ops/js/status.js` does **not** exist on disk. `ops_routes.py` builds it on request from the classic template's `@pure:status` block (§3), so the status logic stays single-source.

## 2. Routes (spec for the P1 lead; full text in `docs/p4-routes.md`)

All GET, all behind live.py's existing Host and `?k=` checks, called after those checks pass and before live.py's `body = kind = None` line (the wiring sends the response and returns). `ops_routes.respond(path) -> (body: bytes, content_type: str, headers: list of (name, value)) | None`; `None` means 404. The dev server uses the same response API; the deprecated split wrappers are removed.

| Path | Returns |
|---|---|
| `/ops` | `index.html` with `data-view="ops"` and a fresh nonce on the boot script |
| `/view/machines`, `/view/pipeline`, `/view/graph`, `/view/terminal`, `/view/accounts` | the same with `data-view="<area>"` |
| `/ops/assets/<name>.css` and `/ops/assets/js/<name>.js` | the file, if `<name>` matches `[a-z0-9-]{1,40}` and the file exists under `skill/assets/ops/` |
| `/ops/assets/js/status.js` | the generated status module |

No other path. No directory listing, no `..`, no symlinks followed outside `skill/assets/ops/`. Every response carries live.py's headers (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`) plus a CSP:

- **Pages:** `default-src 'self'; script-src 'nonce-<n>' 'strict-dynamic'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. `<n>` is 128 random bits, base64url, new for every response, and the same value is written as `nonce="<n>"` on the one `<script data-boot>` of that body (`index.html` is read once per request). No hash, no `'self'`, no `'unsafe-inline'` in `script-src`. Without exactly one boot script the page gets `script-src 'none'`.
- **Assets:** `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.
- **No inline styles:** `style-src 'self'` has no `'unsafe-inline'`, so no module writes `style="..."` into markup or calls `setAttribute('style', …)`. Sizes and colours are set through the CSSOM (`el.style.setProperty('--c', hex(c))`, `el.style.width = …`), which CSP allows. Colours still pass through `hex`.
- **WebKit:** only headless Chromium has run this policy. The lab-ops-ios session checks every keyed `/ops` and `/view/*` in WebKit (iOS Simulator) before integration.

`/view/terminal` is permanently a static page with a link to the terminal origin (D44 a). It never hosts, frames or proxies a terminal, and the CSP (`connect-src 'self'`, `frame-ancestors 'none'`, `default-src 'self'`) could not reach one anyway (D46 b).

Not built, proposed in the same owner exception: `GET /rollups?host=<host_id>&res=60|900&since=<bucket>` → `{"host", "res", "rows": [[bucket, cpu_pct, mem_pct, load1, n], ...]}`, at most 1440 rows, for machine sparklines. Until it exists the page shows current values only.

## 3. Loading the page with the key

Relative module imports do not carry `?k=`, and live.py answers a request without the key with 404. So:

1. `index.html` has one small inline boot script in `<head>`, trusted by the response's nonce. It reads `k` from `location.search` and writes an import map whose keys are the absolute module URLs (`/ops/assets/js/store.js`) and whose values are the same URLs plus `?k=<encoded key>`. It then adds one stylesheet link per name in `data-css` (each with an `onerror` that removes the link quietly, so a sheet that is not installed breaks nothing) and `<script type="module" src="/ops/assets/js/main.js?k=…">`. It copies `document.currentScript.nonce` onto the import map and the main script.
2. The module and sheet names come from the boot script's `data-modules` and `data-css`. Every `.js` under `skill/assets/ops/js/`, the generated `status`, and P4b's `accounts-panel` and `accounts-model` must be in `data-modules`; every `.css` under `skill/assets/ops/` and P4b's `accounts` must be in `data-css` (a test enforces both). A module missing from the map loads without `?k=` and gets 404.
3. Modules import each other with relative paths (`./store.js`), which Node also resolves for tests. The browser resolves them to absolute URLs, which the import map then rewrites.
4. Every `fetch` and `EventSource` URL, every stylesheet `main.js` adds, and every link between views (`<a href>` to another `/view/<area>` or `/ops`) is built by `fmt.withKey(path, location.search)`, which appends the same key. A plain browser or wallboard that follows a view link therefore keeps the key.
5. **Where the key appears:** the import map, the resource URLs the boot script writes, the URLs built with `fmt.withKey` (requests, stylesheets and view-link `href`s). `Referrer-Policy: no-referrer` keeps it out of `Referer`. It is never rendered as visible text, logged, put in `localStorage`, added to the terminal link, or sent to another origin.

`status.js` is generated as `const LIVE = true;\n` + the exact block between `// @pure:status begin` and `// @pure:status end` + `\nexport { liveStatus, liveBasis, badgeParts, actLabel };\n`. A test asserts the block in the generated file is byte-identical to the template's.

## 4. Pure modules (no DOM; each has `tests/js/ops-<name>.test.mjs`)

| Module | Exports | Must hold |
|---|---|---|
| `fmt.js` | `esc`, `PAL`, `hex`, `RATE`, `MB`, `GB`, `dur`, `ago`, `pct`, `withKey(path, search)` | `esc` escapes `& < > " '`; `hex` accepts only `#rgb`/`#rrggbb`, else a palette fallback; `withKey` never adds `k=` when there is none and keeps a `#fragment` last |
| `provenance.js` | `norm`, `style`, `edgeStyle(type, p)`, `PROV`, `INFERRED` | `declared → reported`; anything unknown → `inferred`; inferred is always dashed, orange and prefixed `≈ `; observed never dashed; approve is double only when not inferred; shared tables frozen |
| `match.js` | `matchProcs(machine, procs)` | Behaviour-identical to the classic template's `matchProcs` (parity test) |
| `store.js` | `initial()`, `reduce(state, action, deps)`, `PACKET_KINDS` | See §6. Pure. `now` in actions is epoch **milliseconds**; envelope `ts`, `ts_ingest` and `stale_since` stay epoch **seconds** (floats) |
| `derive.js` | `emptyText`, `counters`, `dispatch`, `rate(log, nowMs, windowS)`, `tokens`, `contexts` | No event ⇒ "No recent events", never 0; Claude and agy tokens/context ⇒ "not available until P2"; Codex context % = `last_input_tokens / context_window` (newest turn), carries `≈`, and is not shown when `last_input_tokens` is absent; the cumulative `input_tokens` is never divided by the window (F4); counters include `check` and `other` and sum to `all`; `rate` uses `ts_ingest` (hub clock) |
| `tiers.js` | `SUB_W`, `widthTier(w)`, `tierInfo(w, h, coarse)`, `MODES`, `autoMode(w, h, saved)`, `SPEC`, `dockHeight(s, vh, rem)`, `AREAS`, `ROLES`, `viewLayout(area, w, h, {count, saved})` | Tiers per §7; every boundary tested; NaN-safe |
| `ui-state.js` | `KEY`, `STATES`, `parseHash`, `defaults`, `load(storage, {hash, w, h})`, `save(storage, s)`, `keyAction(evt)`, `step(s, action)`, `gripKey(...)` | Hash overrides storage; bad JSON ⇒ defaults; `max` never restored; an automatic mode is never saved as the user's choice; `L` legend, `H`/`R` mode (`T` aliases Holo), `G` hide dock, `F` max, `Escape` close; modifiers, repeat and inputs ignored |
| `ring-layout.js` | `wrapPi`, `GAP`, `MIN_ARC`, `allocRing(machines)`, `nodeAngles`, `geo(R, opts)`, `fitRing(W, H, opts)`, `chordPts` | Arcs clockwise from −π/2; slots sum to 2π; empty machine gets `MIN_ARC`; deterministic; finite for degenerate input |
| `feed.js` | `SSE_KINDS`, `createFeed({fetch, EventSource, onAction, now, withKey, search, setTimeout, clearTimeout, events})` → `{start, stop, stats}` | See below |

**`feed.js` protocol** (P1 §7):
- **Polling:** `/live.json` every 15 s, and `/snapshot` on the same timer (F6), which updates only the host flags and the host → machine map. Streaming views keep history in sync through events; history-only views then poll `/history`.
- **History backfill** (all views with `feed: true`): `/snapshot`, then `/history?since=<from>&limit=1000` paged until `next` stops moving. When `events` is true, then open one `EventSource('/events?since=<last id>')`; when false, re-poll history on the 15-second snapshot cycle without opening a stream. `<from>` is `max(0, snapshot.last_id - 400)` on a fresh load or after a reset (F7: never backfill the whole store), else the last id seen.
- **Items:** every `/history` item and every SSE `data` is the flat stored envelope `{v, kind, host_id, epoch, boot_id, host_seq, ts, mono, provenance, source, data}` plus `id` and `ts_ingest` (F1). There is no `env` wrapper. Hub events (`gap`, `collector.reset`) have `host_seq` null, `mono` null, `ts` = ingest time and `source.adapter` `"hub"`; other adapters are `collector`, `sampler`, `claude-register`, `codex-rollout`.
- **SSE names:** P1 sends `event: <kind>`. `SSE_KINDS` lists all 15 P1 kinds (13 collector kinds plus `gap` and `collector.reset`) and must change with every P1 §4 change (F15); a test compares it with the fixture kinds.
- **Reset:** `event: reset`, `id: <max_id>`, `data: {"store_id": "<16 hex>"}`, sent when `max_id - since > 10000`, `since < min_id - 1` or `since > max_id`. The feed closes the stream, dispatches `{type:'reset'}`, and reloads `/snapshot` then `/history` from `max(0, last_id - 400)`. A `/snapshot` whose `store_id` differs from the one held, or whose `last_id` is below the ids seen, also means the ids restarted (the store resets first).
- **Errors:** a 404 on any P1 route ⇒ `{type:'collector', on:false}` and retry every 60 s; an SSE error closes the stream and reconnects through `/snapshot` and `/history`; separate backoffs (3, 6, 12, 24, 48, 60 s) for loads and stream; a 503 (the hub's 8-client cap) backs off the same way. Dedupe by id happens in the store. A throwing consumer never stops polling (`stats().consumerErrors`).
- **One feed per page** (F10): `main.js` creates at most one feed, and opens `/events` only in views that need events. `stop()` closes the stream and the timers while `document.hidden`; `start()` on becoming visible reloads `/live.json`, `/snapshot` and `/history` from the last id, then reopens the stream.

## 5. DOM modules (thin; smoke-tested with a fake DOM where practical, otherwise by the headless checks)

**Mount interface.** Every DOM module except `main.js` exports `mount(el, ctx)` returning `{render(state, dirty), resize(w, h), destroy()}`. `ctx = {esc, hex, ui, setUi(patch), select(id), selected(), openInspector(ref), now(), reducedMotion(), view, withKey(path)}`. `render` is called by `main.js` inside its single rAF loop only when something changed (`dirty` is a Set of `'machines' | 'agents' | 'log' | 'pulses' | 'hosts' | 'ui'`). Each DOM module owns its own stylesheet (`machines.css`, `pipeline.css`, `panels.css`, `dock.css`; `chrome.css` for header, legend, inspector and views). Markup strings never contain `style="..."` (§2); per-element sizes and colours are applied through the CSSOM after insertion.

The dock also exposes `frame(width, rem)`, bound to its mount handle by `mountRegions`, so the focused graph can supply the Ring drawing height from current width; Holo owns its scene aspect ratio in CSS.

LP10c keeps the reader's place through the shared `ctx.keepPlace(fn)` boundary: it wraps the
frame's chrome, region renders and graph sizing, synchronous store subscribers when present,
and the accounts panel's async mount, load, poll and cooldown paints. The accounts slot passes
that boundary through to the panel. Pulse-only and header-only frames do not measure layout.
The reader line is the sticky header's bottom (or zero). One query supplies persistent regions,
bus, role columns, panels and legend, plus keyed agent cards, machine cards, dispatch rows,
ports and event rows in document order. Rect visibility is checked before computed styles;
ancestor clipping counts, fixed elements are skipped, and content inside inner scrollers
(including the Run Log) never becomes a window anchor. The log anchors on its panel instead.

A spanning section descends through all spanning grid peers before falling back to an empty
stretched column. It keeps priority over a following section that starts below the line.
Keyed items must start at or below the reader line. The anchor records up to four next visible
keyed items in its own stable container, then that container as a final fallback. Rebuilt keys
are matched as raw attributes, first inside that container and then in the app, accepting only
matches that still belong to the original container. Identity values never enter CSS selector
syntax. A removed or moved card hands over to the first surviving entry; failed lookups cannot
interrupt a frame or subscriber dispatch. If the stable container disappears, no correction runs.

If the page was within two pixels of its end and scrolled down, it stays at the new end only
when the page grew. On shrink the browser's own clamp decides, and unchanged page height
never triggers a bottom correction, including during rubber-band overscroll. Otherwise one
non-animated two-number window scroll corrects the anchor's displacement when its magnitude
is at least half a pixel. The root keeps native `overflow-anchor` disabled to prevent double
correction. Top-of-page, modal scroll-locked and maximised-dock renders do not correct; user
UI/selection changes skip correction through their next frame so opening details, collapsing
content or choosing a role retains its existing behavior. LP9's focus restoration with
`preventScroll` remains separate. Tests model flow, stretched grids, nested clipping, inner
scrollers and document-end clamping; rendered browser and WebKit checks remain the lead's
responsibility.

`main.js` (wires feed → store → render, one rAF loop with dirty flags, nothing drawn while hidden, DPR capped at 1.5, live `matchMedia('(prefers-reduced-motion: reduce)')`, stops the feed while hidden), `header.js` (its links to other views use `ctx.withKey`), `machines.js`, `pipeline.js` (Agent Activity column + role columns), `panels.js`, `dock.js` (Holo | Ring controller), `holo-view.js`, `ring-view.js`, `inspector.js`, `legend.js`, `views.js` (per-area plan and mounting), `terminal-view.js`, `accounts-slot.js` (dynamic `import('./accounts-panel.js')`; on failure an empty state "Accounts panel not installed").

**`terminal-view.js`** is permanently a static link to the terminal's own origin (D44 a): a bare `https://` origin set at deploy time, rendered as a plain `<a href>` without the page key; when none is configured, an empty state saying so. It never hosts, frames or connects to a terminal, and nothing on this page reads or runs a shell (D46 b).

**The accounts interface** (P4b ships `accounts-panel.js` and `accounts-model.js` on branch `p4/accounts`; `p4/ops` must work without them): `accounts-panel.js` exports `mountAccountsChip(el, ctx)` and `mountAccountsPanel(el, ctx)`, each returning `{update(), destroy()}`. `ctx = {fetchJSON(path) → Promise, getState() → store state, subscribe(fn) → unsubscribe, openPanel()}`. Codex usage is read from `state.sessions` (§6: `harness === 'codex'`, `usage.rate_limits`, `usage.last_input_tokens`, `usage.context_window`, `usageTs`); P1 never sends `plan_type` or `resets_in_seconds`. The page calls the chip in its header and the panel in `/view/accounts` and in the bottom row next to "Tokens & context". All text from data goes through `esc`; all colours through `hex`. The machine `host` field from `/live.json` is never rendered.

## 6. Store semantics

Actions: `{type:'live', body, now}`, `{type:'snapshot', body, now, seen}`, `{type:'history', body, now}`, `{type:'event', id, kind, env, now}` (`env` is the flat SSE `data` object itself, never a wrapper; `id` and `kind` are the SSE `id:` and `event:` lines, and `env.kind` wins when present), `{type:'reset'}`, `{type:'collector', on}`, `{type:'error', what, now}`.

- **Machines and agents** come from `/live.json` `machines[]` (records, provenance `reported`) and `metrics[<machine id>]` (observed). Look metrics up by machine id; never iterate `metrics` keys (`taken` lives there). A body without a `machines` array is ignored and the previous state kept. P1 never serves a machine's `collector` block; the store drops `collector` and `host` from every record anyway, and the `host` field is never rendered.
- **Hosts → machines:** only through `/snapshot` `hosts[<host_id>].machine_id` (`state.hostMap`). A `host_id` may differ from the machine id (a `collector.host_id` override). Never join by name, never read the collector block or SSH alias. A host with `machine_id` null, or not in the snapshot yet, is kept per host under `state.unknown` and shown at machine level as "unknown machine"; when a later snapshot maps it, its log, session and break entries move to that machine.
- **Status** per agent: `liveStatus` and `liveBasis` from `status.js`, on the procs that `matchProcs` gives that agent. Unmatched procs become "not in records" nodes, always `inferred`.
- **Snapshot** sets per-host `stale`, `staleSince` (`stale_since`, float epoch seconds or null; `staleSinceMs` for display), `sampleFresh`, `offset` (`offset_s`) and the latest sample (`latest_sample` is the `host.sample` **data object**, not an envelope). It also records `store_id`. A stale host is drawn dimmed with "stale since HH:MM" and never animates. It is re-read every 15 s (§4), so a host that goes stale or recovers changes without a reload.
- **Events** are flat envelopes (§4), applied in id order; an id ≤ `lastId` is dropped. The run log keeps 400 entries and excludes `heartbeat` and `host.sample`; each entry keeps `ts` (host clock) and `ts_ingest` (hub clock). Log text is composed from `data` fields only.
- **Animation** (the `pulses` list, consumed by the views): only envelopes with `provenance === 'observed'` produce a pulse, only when they arrive live (SSE, not `/history`), only for a host that is not stale, and only for `proc.start`, `proc.exit`, `session.start`, `session.update`, `session.end`, `turn.start`, `turn.end`, `compaction`, `gap`, `collector.reset`. Pulses attach to a machine, or to an agent card only through an exact Claude pid join (`session.*.data.pid ∈ latest_sample.procs[].pids` of a matched group). `PACKET_KINDS` is empty in P1: nothing travels along an edge.
- **Edges:** none in P1. Machine → agent membership is the only structure. `awaiting` is always empty.
- **Sessions** live in `state.sessions`, keyed `<host_id>|<session_id>`: `{hostId, host, harness, sessionId, agent, status, ended, usage, usageTs, turns, lastTurnMs, compactions}`. `host` is the mapped machine id or null. `usage` is the last `token.usage` `data`; `usageTs` its envelope `ts` (epoch seconds). In `usage`, `input_tokens` is the session's **cumulative** input and `last_input_tokens` the newest turn's input (what fills the context window). Codex `token.usage`, `turn.*` and `compaction` attach to the machine through `host_id` and to the session id, never to a card.
- **`gap` / `collector.reset`** add a visible break marker for that host. Never interpolated.
- **`reset`** returns `initial()` except UI-independent config.
- **Collector off** (P1 routes 404): the bus, log and graph show "Event feed not enabled yet: showing 15-second snapshots". Polling surfaces keep working.

## 7. Width tiers and the focused views

| Tier | Condition | Page |
|---|---|---|
| `fold` | w < 520 | one column; folded Duo (382×562) and phones |
| `narrow` | 520 ≤ w < 900 | unfolded portrait (669×786, 669×951) |
| `mid` | 900 ≤ w < 1180 | landscape (951×669) |
| `wide` | 1180 ≤ w < 1800 | desktop |
| `wall` | w ≥ 1800 | side panels move right; ≥ 2300 root font 20px |

`/ops` is the full Option D page (it may scroll on small screens). Each `/view/<area>` has **no top navigation of its own**. Under the LP5 owner decision, machines, pipeline, graph and accounts **fit the available width and scroll vertically as a page at every size and orientation**, from 320 px wide up. Machine cards and role lists take their natural height; pipeline reading order is Agent Activity, role cards, then Run log. The Run log grows naturally with a maximum of 60% of the viewport height and may scroll internally. Accounts uses natural-height cards. No focused data region is allocated a share of viewport height.

These four plans set `scroll: true`; `main.js` adds `.scroll-view` to the app and `.is-scroll-view` to the document root. The legacy `data-fit="<area>"` markers and height calculations in `tiers.viewLayout` remain for compatibility with existing helper callers. The focused machine mount leaves its column count to the CSS auto-fill grid and keeps normal card detail at every height; it does not call `viewLayout`. Focused pipeline arrangement uses only width tiers, with no activity height allocation or `--ah` write. The static terminal page keeps its viewport frame. `/ops` keeps its existing layout. A same-origin link to another `/view/<area>` is a plain `<a href>` built with `fmt.withKey` (§3), which the app turns into a tab switch.

LP7 removes the unused `--ah` write from `/ops` too. On views without a dock, F is ignored and
an initial or changed `#state=max` (including `#graph=max`) is normalised to the previous saved dock state,
so one Escape can clear role focus and a later save preserves the `/ops` dock preference.

The focused graph's page view stays expanded in the scrolling document; a collapsed state is treated as expanded. Holo's scene is square below 520px and 16:10 above, with controls, machine chips and every agent name in natural flow below. Its scene height comes only from width. Ring retains its width-derived drawing height (`max(20rem, width × 0.65)`) through `views.graphFrame` and CSSOM, with its roster and legends below. Neither page drawing derives its height from viewport height.

**LP8 focused graph expansion:** the visible Max button has a minimum 44×44 target. It and F open a screen-filling view inside all four safe areas. The same button changes to Restore with `aria-pressed="true"`; it and Escape return to the page. Holo/Ring buttons and H/R (T alias) remain available. Escape closes the inspector first, then restores the graph. Expansion uses the existing transient `max` state: saving stores its previous page state, and opening/reloading the focused graph starts in page view even with an initial max hash. There is no new storage or UI-state module change. This explicit expansion is the graph's only viewport-height exception. It shares LP7's scroll lock with the inspector and restores the original page position after the last layer closes, including on dock unmount. The header behind the overlay is inert; the inspector remains usable above it.

LP8b captures the graph's opening scroll position before any fixed-layout state or class write, for
button, F and changed max-hash entry. Rejecting an initial graph max uses the stored previous dock
state internally (collapsed still draws as the expanded page), preserving the owner's `/ops` preference.
Switching away from focused content inside the expanded graph moves focus to the visible mode switch;
switching back restores the still-mounted content target, so Holo camera arrows remain reachable after H or T.
A removed target falls back to the selected mode button. Inspector sheets keep LP7's safe-area-aware
height cap inside max too, including both viewport-unit fallbacks.

Expanded Holo keeps the same scene, camera controls and accessible roster inside a vertically scrolling host. Expanded Ring uses the pre-LP5 max sizing and label thresholds: port/name labels when the stage is at least 560×480 CSS px at a 16px root, port numbers only below that threshold, with names available through busy chips and node inspection. Busy/waiting lists, Reading the ring and Machine arcs follow below; the expanded Ring scrolls vertically inside its frame. `/ops` retains its existing graph dock sizing, maximisation, G and Escape order. Rendered fit and readability are checked by the lead at 382×562, 669×786, 786×669 and 1440×900 against the owner's reference screenshots; source, canvas and geometry tests are not visual evidence.

| View | Shows | Feed |
|---|---|---|
| `/ops` | everything | `/live.json` + `/snapshot` + events |
| machines | machine blocks with bars and details | `/live.json` + `/snapshot` + events |
| pipeline | Agent Activity column and the role columns (Plan, Build, Review, Merge, Human approval), labelled as roles, not live stages | `/live.json` + `/snapshot` + events |
| graph | the mission graph, Holo \| Ring, sized from width in the scrolling page | `/live.json` + `/snapshot` + events |
| terminal | a static link to the terminal origin (§5), permanently | none |
| accounts | the P4b panel when installed, else an empty state | `/live.json` + `/snapshot` + bounded `/history` every 15 s (+ `/accounts.json` from P4b); no `/events` |

At most one `/events` connection per page, held only while the page is visible (the hub allows 8 SSE clients in total).

**LP4 /ops responsive layout:** the machine stack uses full-width cards, one per row, at 520 px and below,
with no horizontal scroller or scroll snap. Collapsed cards put cpu, gpu and mem side by side in three
groups beneath the name; expanded cards retain their detailed readings. From 521 px through 1180 px,
cards wrap in an auto-fit grid with a 7.5rem minimum (capped at the available width); five compact cards
fit one row at about 669 px with the default font size. At 1180 px and below, the non-focused Agent
Activity bus sizes to its content, with a 2.75rem canvas rail in strip layouts; focused-view sizing and
the desktop layout kept their existing rules in LP4 (focused sizing is superseded by LP5 above). The lead checks the rendered results at 382×562, 669×786,
390×844, 1440×900 and 2560×1440. The disabled accounts panel says "Account readings are off on this server";
account approval was granted before LP4.

**LP5 visual verification (lead-owned exception):** 382×562 and 562×382 folded; 669×786, 786×669 and 951×669 unfolded; 1440×900 desktop. Check page scrolling, natural-height regions, wrapped columns, no horizontal scrolling, and both Holo and Ring. Builders run source regressions in `ops-responsive.test.mjs` and the full required suites, without starting a browser or server.

**LP6 pipeline readability and interaction:** applies to both `/view/pipeline` and `/ops`.
Agent cards grow with their content and wrap every field, including long names, tasks, status and stale labels.
Text uses a fixed AA-contrast card palette rather than the machine accent; idle, off and stale cards retain
full text opacity with muted borders and accents. Every card body field is at least 13 px through 900 px.
Machine colours remain on glyphs, borders and ports; inferred entries retain dashed orange styling and `≈`.

Each role header is an h3 containing a native button with pressed/expanded states. Selecting it shows
only that role as one full-width list; the Roles header names it. All roles or Escape returns to all five roles and focuses the
role's header. Run log and Agent Activity have native show/hide buttons. The collapsed log retains its
event count, including zero or feed-off counts; expanding restores the existing bounded log scroller.
Collapsed Activity retains the port count, events/minute (or No recent events), and machine colour key in
its header summary. L hides the expanded legends; the collapsed summary always retains its machine key.
Only `role` (a known role id or null), `logCollapsed` and `activityCollapsed` (booleans) are added to the
existing `lab-ops-ui` localStorage record. They default to all roles and both panels expanded. No agent
data, selection or popover details are persisted.

The bus's numbered ports are native buttons over the canvas rail, with CSSOM rectangles shared by the
trunk junctions and the machine-lane connections (LP6b), in a named Agent ports group. Targets are at
least 44×44 CSS px. Focused pipeline views use the full rail width at every tier, with multiple joined bus rows when the targets
cannot fit in one row. The desktop /ops side bus keeps its vertical arrangement with the same target
minimum. Rail height comes from width, port count and machine lanes, never viewport height; it cannot
flex-grow or shrink separately from the drawing. In every /ops arrangement, the bus container takes
the natural height of its header, rail and key without clipping. Band and stack rows use content height
at every viewport width, including desktop viewports whose pipeline region is under 900 px. The
columns-tier vertical rail height is unchanged by LP6c. Stale ports use muted AA text and dimmed borders;
inferred stale ports retain the orange dashed border and ≈. Resize, the rail's ResizeObserver, roster
changes and button-markup replacement recompute positions. Each wrapped row retains its machine lanes, breaks and
observed-event highlights. The canvas retains machine membership lanes and junctions. A port opens one
larger dialog over the page using the existing inspector's full details plus role, port, process summary
and stale label. Inferred ports open their inferred process details. The close button, backdrop tap or
Escape dismisses it and returns focus to the port, including after a port-list rerender; if the agent
disappears, it closes and focuses the Activity toggle. Tab stays within the dialog. Escape closes one
layer at a time: the port pop-out, then an open inspector, then a maximised dock, then role focus. The
inspector closes before dock restoration regardless of where focus is; role focus stays set until the
dock is restored. Modifier, repeat and editable shortcut exclusions remain. Render updates refresh the open details. No feed,
network, CSP, route or event-attribution change is involved. Contrast arithmetic, source layout guards,
state persistence and synthetic DOM interactions are automated evidence; rendered phone layout remains
the lead's visual check under the LP6 brief.

LP8b suppresses page shortcuts while the pipeline pop-out or an inspector sheet is open. Escape keeps
the one-layer close order and Tab keeps its existing behavior. Side inspectors and closed or unmounted
modal details do not suppress page shortcuts; resizing across the sheet boundary updates this behavior.

**LP7 card opening and scrolling:** role cards use the same pop-out as ports at every width on
`/view/pipeline`, and on `/ops` at 1180 px and below. Above 1180 px, `/ops` role cards keep the
shared side inspector and cross-region selection. Click, Enter and Space open the same details,
including inferred entries. Closing returns focus to the originating role card or port, including
its replacement after a render; a removed agent falls back to the Activity toggle. Collapsed
Activity does not close a role card's pop-out.

The pop-out starts at the top safe area plus 1rem and scrolls inside its bounded card. Its bottom
clearance is the bottom safe area plus 4.5rem for the floating tab bar and margin. The remaining
inspector sheets use the same bottom clearance and fit within the available viewport. Event text
wraps, and the empty event row spans the list so "No recent events" stays complete.
Both scroll containers contain overscroll. While a pop-out or inspector sheet is open, `.card-open`
on `html` locks the page and fixes the body at its saved offset, blocking backdrop scrolling too.
LP8 also uses this lock for focused graph expansion, the other explicit LP5 document-overflow exception. Overlapping layers share the opening position;
button, backdrop, Escape, roster removal and unmount release the pop-out lock, while closing,
roster removal, unmount or resizing to the side inspector release the sheet lock. The last release
restores the original page position and normal scrolling. Stale inferred ports override the
theme's important border colour with a dimmed orange dashed border. Automated DOM and CSS tests
cover these contracts; the lead checks rendered scrolling and bottom-bar clearance at 382×562,
669×786, 786×669, 951×669 and 1440×900.

LP8 resets the reused pipeline pop-out to its top-left on every open, including a different
agent and reopening the same card. Ordinary live redraws preserve the current reading position.

## 8. Provenance rules on screen (investigation §7.3)

Observed: solid. Reported (and declared): outlined. Inferred: dashed, orange, with "≈". Only observed events animate. Clicking a pulsed element opens the inspector with its source event id.

## 9. Privacy

Fixtures use machines `alpha`, `bravo`, `charlie`, `delta`, `echo` (host_ids include `bravo-1` and an unmapped `foxtrot`) and labels like `lane-1`. No real hosts, users, paths, emails or usage figures anywhere. The machine `host` field is never rendered; the SSH alias never reaches the browser.


## 10. Holo Space renderer and dock (LH2–LH3)

The owner decision in `docs/briefs/p4-holo.md` supersedes D11 for the Graph tab and
ops graph dock: Holo Space replaces Tree everywhere; Ring stays. LH3 mounts
`holo-view.js` through the dock and retires the Tree modules and their boot entries.
The switch is Holo | Ring; H selects Holo and T remains an alias. Radio arrows,
Home and End retain their behavior. Defaults are Holo on desktops and landscape
sub-desktop screens, Ring on portrait or square sub-desktop screens. The existing
UI record migrates mode `tree` and height `h.tree` to `holo` and `h.holo` (an existing
`h.holo` wins); both legacy `#graph=tree` and `#graph=holo` select Holo. Unknown
modes retain fallback behavior. No new storage key is added. Dock height defaults
carry over to Holo. The dock notifies inactive Holo of the latest state, so a
collapse or mode switch stops its frame loop and releases its pop-out immediately.
Hidden Holo (Ring mode, a collapsed dock or a hidden page) skips scene layout,
canvas measurement, drawing and DOM rebuilding, including resize callbacks and
reduced-motion highlight timers. A stage outside the viewport stops only canvas
work: each render still updates the machine bar, roster and open card, laying out
the scene for that DOM without measuring, drawing or scheduling frames. On
resumption Holo lays out the latest state using its previous scene. Every hidden
render folds only structured observed evidence, clock caps and the age clock
used for unknown-boundary stale freezing, without geometry work, so
observations survive the store's 400-entry log rollover. This evidence follows
the same stale boundary, roster identity and store-epoch rules as visible Holo;
store resets discard evidence while preserving placement slots. Hiding Holo
also cancels deferred taps, so returning by keyboard cannot open an old card.
The renderer uses only the existing store and shared inspector renderer/scroll
lock, with no library or network call.

Holo's open card owns keyboard input at window capture, before the pipeline's
document capture listener regardless of registration order. The first Escape
closes only that card and returns focus to its opener; the next Escape can clear
the remembered role. Closed cards leave page keyboard handling available.

`mount(el, ctx)` returns `render`, `resize` and `destroy` like Ring. Camera, focused
machine, stable slots and historical scene evidence are transient per-document
WeakMap state, so remounts, view switches, expansion and hidden pages always chain
the previous scene. Store identity changes or a rewound event id clear historical
evidence and event effects while retaining angular slots. The layout reset option
disables both carried evidence and stale-distance freezing for that one layout.
Removed agents leave the current scene. The stale boundary wins over
carried evidence newer than that boundary, even if the node becomes unobserved;
carried evidence otherwise remains historical and is not re-resolved against a
changed process roster. Without a stale boundary, distance freezes only when the
old and new observation times agree, so new evidence cannot retain an obsolete
freeze. Hidden folds retain the last usable age clock; resuming freezes at that
folded age rather than the pre-hide scene's distance. Store resets invalidate
the previous epoch's freeze for one layout, even after an intervening hidden fold.

Each machine is a free-floating cloud around a small core spark, with a facing
name label, above a faint shared floor grid. There are no machine rings, halos,
lattices, stage decks or floor circles. Stage height comes from role/kind, explicitly
labelled as a role rather than a live stage. Age distance remains logarithmic from
18 to 100 units and caps at ten minutes; the distinct 118-unit outer shell means
no observed activity. CPU has a nonzero missing-sample floor and is labelled
"no sample" when absent. Stable angular slots retain the approved fifty-agent
capacity; re-quantising beyond 64 in one band remains outside that scene contract.

A common solid-footprint scale per machine/stage fits CPU sizes into actual
world-space gaps with a conservative quarter-gap budget for foreshortening at the
default fly-in elevation. Projection never refits sizes from screen gaps, so
orbiting changes only perspective, not the CPU scale. No pixel floor enlarges
solid points in crowded bands. Edge-on 3D occlusion is handled by front-first
picking, rather than pumping CPU sizes. The soft radial light uses the unfitted
CPU size with the prototype's 2.5-pixel light floor; it can overlap while solid
cores remain small. Busy light breathes independently of the solid footprint;
stale clouds stay dim and still. Machine centre spacing increases with machine
count so twelve unknown-age shells plus maximum node sizes remain apart. Picking
uses at least the actual solid radius and a minimum of 14 pixels for mouse or 22
for touch; a front disc covering the point wins over a closer centre behind it.

The initial overview and Reset fit the actual occupied node footprints and core
sparks, plus a margin, to the canvas aspect. Camera-space bounds centre the
perspective silhouette; empty never-observed shells are not reserved. The overview
refits the occupied silhouette on every draw as it turns or nodes age, including
when Auto rotate resumes, so a full turn keeps every cloud on canvas while
retaining the occupied-extent framing. Resuming from a manual overview camera
uses the same 900 ms eased flight as Reset before per-draw fitting resumes;
resuming a focused machine preserves its target and radius. Auto rotate during
a Reset, All machines or 0 flight keeps that flight's target and original easing
clock. Turning Auto off and straight back on without moving starts rotation
without a new flight. The fit reserves
the top HUD height as an asymmetric top margin while keeping occupied discs
inside the canvas. Manual camera choices and in-progress
flights keep their own camera paths. A resize
or roster change refits an untouched overview; manual camera choices and
fly-in stay transient across remounts. Camera-facing cluster plates show names,
busy/agent counts and stale time as one collision unit, with the focused machine
first, then busy count. Plates try alternate positions or are omitted whole;
their anchors follow the occupied clouds. A small HUD key labels ↕ STAGE and ↔ IDLE TIME;
a focused cloud adds PLAN, BUILD, REVIEW, MERGE and PERSON captions beside its
bands. Agent labels use opaque plates with bounded, disjoint rectangles, trying
alternate offsets before skipping a name. Focused/selected names get priority,
then busy, review, waiting, idle and not running. Status ranks use an own-key
map, and equal-status names use stable ids. A free prior slot is retained;
three-draw visibility/slot decisions and entry clearance steady labels while
orbiting. A still scene requests the few extra frames needed to settle pending
plate decisions and their short residence, then stops rendering. A zero-area
stage suspends all frame requests, including deferred draws, busy-node motion
and Auto rotation, and drawing resumes on the next sized resize.
Reduced motion applies placements immediately because no animation
frames run to settle visibility. HUD and stage-caption space remains reserved. The complete list remains
in DOM. Focus readout markup changes only when its content changes.

Drag orbits with inertia; pinch/wheel zooms; right drag or two fingers pan. An
unfocused wheel scrolls the page; focus/touch engages scene zoom. Double-tapping a
cloud or choosing its machine chip flies the camera in and filters the real DOM
agent list. Canvas mouse and touch card opens wait 330 ms for a second click/tap;
a second primary press begun inside that window holds the pending open until
release, even if release crosses the original deadline. Its click flies in;
its drag opens nothing. Escape and non-primary presses cancel the pending open.
Escape during a held second press also cancels that release, so it cannot create
a new pending card open; a later fresh press works normally.
A second click/tap, drag, multitouch, pointer cancellation and destruction clear
that pending open. A new pointer down elsewhere, fly-in, overview, controls or another card also cancel it.
Enter and clicks on agent list rows open immediately; a mouse double-click on a
cloud flies in before any card overlay can intercept the second click.
Reset view and 0 return to all machines.
Camera controls are native
44-pixel-minimum buttons. With the scene focused, arrows orbit, plus/minus zoom,
1–9 choose machines and Enter opens the focused or first agent. Every agent name
is independently reachable by Tab without using the canvas.

Each newly observed, attributed live event gets a core-to-node comet, deduplicated
by event id. Age uses the event's own time plus the host offset (hub minus host
seconds) when available. Future corrected times cap at receipt (ingest time for
history, or the first layout time as a last resort when both are absent). When
ingest is absent, that cap is retained by event id and its own timestamp while
the event remains in the log. The timestamp identity excludes the host offset,
so the same event keeps its cap through host-offset changes, missing process
attribution, and pruning of a live
receipt without an ingest timestamp. A stored cap applies only when neither a
receipt nor ingest is available and the event's own timestamp still matches;
fresh receipt/ingest clocks and a replacement timestamp supersede it even if an
undetected hub restart reuses the id. Store reset clears it; log eviction removes
its cache entry while historical node evidence continues to age. Repeated layout
never advances the cap. A missing numeric event timestamp uses ingest time.
With neither numeric clock the age stays unknown. Animation eligibility requires corrected observation
time no more than 15 seconds before receipt and a live receipt inside the existing
five-second pulse window. Both motion modes use that same rule. The animation
clock starts at receipt: a comet delivered 0.2, 1, 3, 5 or 10 seconds late plays its
full 2.4 seconds; a 20-second outage backlog sets age without animating. Static
reduced-motion highlights last five seconds from receipt.
Ages and comet eligibility assume the browser clock is roughly in step with the
hub clock; Holo does not estimate browser-to-hub skew. Reduced-motion paints do
not advance the animation frame budget, so enabling motion resumes without a
synthetic catch-up delay.
Backfill alone never animates; inferred and stale nodes never emit trails.
Optional event-order ribbons
say "event order, not a message between agents"; a first event, expired
predecessor or repeated-agent event uses a core comet instead of a self-ribbon.
There is no links switch or fake
agent relationship. Stale labels say "stale since HH:MM", or "time unknown" when
the boundary is absent. Stale nodes have no breathing glow. Reduced motion disables
comets, flights, inertia, auto-rotation and animation loops; observed events get a
static highlight described by the caption, cleared by one expiry timer that
re-arms until every mark expires. Auto-rotation stops on interaction; its pressed
state reflects actual rotation, and one click resumes it. Draws and pointer bursts
share the rAF timestamp with a 15 ms tolerance. Advancing by whole 16.7 ms budgets
retains the remainder: 60 and 120 Hz keep their cadence, and 75, 90, 100, 144 and
165 Hz displays draw near 60 fps. Canvas dimensions are written only on actual size changes;
stationary scenes draw only on change. Page visibility, intersection visibility,
the active-view predicate and unmount stop the loop.

On the focused view and ops at 1180 pixels or below, nodes open a top-aligned
pop-out using the existing inspector details. Wide ops delegates to its inspector.
The pop-out contains overscroll, clears top/bottom safe areas and the floating
bottom bar, traps Tab in both directions including container/outside focus, owns
page shortcuts and closes by button, backdrop or
Escape. Every open starts at the top; live details refresh preserves reading
position. Agent and machine names use bidi isolation in rows; the pop-out header
is isolated locally without changing the shared inspector module. Rebuilt machine
controls retain focus by action as well as by machine/node. All closes, roster
removal, view deactivation and unmount release the shared scroll lock
and restore focus to the opener or a surviving fallback. Ordinary page geometry
is square below 520 pixels and 16:10 above, based only on width. Lists and controls
follow in natural flow; inside the existing expanded dock frame the host scrolls
vertically with the same scene state. Expansion and its lock remain dock-owned.

Node synthetic DOM, camera/canvas, footprint, lifecycle, CSS and security checks
are automated evidence only. The lead owns visual comparison with the rings-removed
prototype at 382×562, 704×786, 786×669 and 1440×900, plus actual phone smoothness
and WebKit acceptance. No browser or server is started by the builder.


LH3 input and clock carry-overs: a third stationary press within 330ms of a
completed double press is absorbed, preserving the machine flight without opening
a card. Dragging still takes camera control. Escape, camera actions, engaged wheel,
non-primary and chorded buttons cancel held tap releases as well as pending opens.
Auto preserves an existing overview flight's ease; an orphaned machine fly-in is
replaced by an eased overview resume. A receipt cap survives a corrected-clock
round trip below that receipt and later pulse pruning. Caps for replacement
clocks or timestamps are cleaned up. Single-axis zero-area stages stop the loop
and resume when both dimensions have area.
