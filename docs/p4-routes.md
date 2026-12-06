# P4 routes: spec for the P1 lead

Track 2 · branch `p4/ops`, continued in lane P. Implements `docs/p4-design.md` §2-§3. LP2 wires these routes into `live.py` under the owner exception in AGENTS.md §7. Visual and WebKit checks remain the lead's before integration.

## Wiring

`import ops_routes` sits next to live.py's other imports (both files sit in `skill/scripts/`). In `Handler.do_GET`, these six lines run right after the `?k=` check: after the `return` under `hmac.compare_digest`, and **before** the existing P1 dispatch and live.py's `body = kind = None` line. The snippet sends the whole response and returns, so that line (which would reset anything assigned earlier) never runs for an ops route. The accounts feed's early return follows this block (`docs/p4b-accounts.md` §5).

```python
        hit = ops_routes.respond(path)
        if hit is not None:
            self.send_response(200)
            for name, value in [("Content-Type", hit[1]), ("Content-Length", str(len(hit[0])))] + hit[2]:
                self.send_header(name, value)
            self.end_headers(); self.wfile.write(hit[0]); return
```

`path` is live.py's own `self.path.partition("?")[0]`, still percent-encoded. Any path `respond` does not know returns `None` and falls through to the existing code, which answers 404. `/` stays the classic page. `respond` reads files without `LOCK`; it touches no shared state.

## API

- `ops_routes.respond(path) -> (body: bytes, content_type: str, headers: list of (name, value)) | None`. `None` means 404. The headers belong to that one response: a page's CSP carries the nonce written into that page's body, so never reuse them for another response.
- The dev server and live.py wiring both use `respond`; the deprecated split `route` and `headers` wrappers have been removed.
- `ops_routes.ASSETS` is `skill/assets/ops/`; `ops_routes.TEMPLATE` is `skill/assets/template.html`. Both are read on every request (each page response reads `index.html` once), so edits show without a restart.

## Route table

| Path (exact, raw) | Body | Content-Type |
|---|---|---|
| `/ops` | `index.html`, `data-view="__VIEW__"` replaced by `data-view="ops"`, boot script given a nonce | `text/html; charset=utf-8` |
| `/view/machines`, `/view/pipeline`, `/view/graph`, `/view/terminal`, `/view/accounts` | the same with `data-view="<area>"` | `text/html; charset=utf-8` |
| `/ops/assets/js/status.js` | generated: `const LIVE = true;\n` + the template's `@pure:status` block + `\nexport { liveStatus, liveBasis, badgeParts, actLabel };\n` | `text/javascript; charset=utf-8` |
| `/ops/assets/<name>.css` | `skill/assets/ops/<name>.css` | `text/css; charset=utf-8` |
| `/ops/assets/js/<name>.js` | `skill/assets/ops/js/<name>.js` | `text/javascript; charset=utf-8` |

Rules:
- `<name>` is `[a-z0-9-]{1,40}`, matched on the raw path with no decoding, so `..`, `%2e%2e`, `//`, `\` and trailing slashes never match.
- The resolved file must be a regular file inside `skill/assets/ops/`. A symlink resolving outside it is a 404.
- `.css` only directly under `/ops/assets/`; `.js` only under `/ops/assets/js/`. Nothing else, no listings, no trailing-slash variants.
- `index.html` must contain `data-view="__VIEW__"` exactly once, or the page routes 404.
- `status.js` is always generated (a file of that name on disk is ignored). If either marker is missing, repeated, or out of order, it is a 404.
- `/view/terminal` is permanently a static page with a link to the terminal origin (D44 a). No terminal, WebSocket, PTY or proxy route is ever served here (D46 b); see the owner exception below.

## Headers

Every response: live.py's three headers, then a CSP.

```
Cache-Control: no-store
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

Pages (`/ops`, `/view/*`):

```
Content-Security-Policy: default-src 'self'; script-src 'nonce-<n>' 'strict-dynamic'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

`<n>` is a fresh 128-bit value per response (`secrets.token_urlsafe(16)`, 22 base64url characters). `respond` writes it as `nonce="<n>"` on the one `<script data-boot>` tag of that same body. If `index.html` does not have exactly one `<script data-boot>` tag, or that tag already has a `nonce`, no nonce is issued and the page gets `script-src 'none'`: no script runs.

- `'strict-dynamic'`: scripts the nonced boot script inserts (the import map and the main module), and their imports, are trusted. The boot script also copies its nonce onto both, so a browser that checks the nonce on inserted inline scripts still runs the import map. There is no hash, no `'self'` and no `'unsafe-inline'` in `script-src`, and no host fallback: a browser that cannot run the boot script cannot load the keyed modules anyway.
- `style-src 'self'` with no `'unsafe-inline'`: stylesheets come only from `/ops/assets/`. Inline `style="..."` attributes in HTML strings are blocked; the DOM modules set sizes and colours through the CSSOM (`el.style.setProperty`, `el.style.width`), which CSP allows.
- `connect-src 'self'` covers `/live.json`, `/snapshot`, `/history`, `/events` and `/accounts.json` on the same origin, and blocks any other origin (including the terminal origin's `wss://`).
- `frame-ancestors 'none'` and `form-action 'none'`: the pages are never framed and post nothing.

Assets (`.js`, `.css`): `Content-Security-Policy: default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. It only matters if an asset URL is opened as a document.

**WebKit check (required before integration).** Only headless Chromium has run this policy. The lab-ops-ios session must load each keyed `/view/*` and `/ops` in WebKit (the iOS Simulator) and confirm: the import map applies (module requests carry `?k=`), no CSP violation is reported, and styles apply. LP2 supplies the wiring for review; it does not perform or establish this integration check.

## The boot script

The page's only inline script, in `<head>`. It reads `k` from `location.search` and appends to `<head>`:
1. an import map from each `/ops/assets/js/<module>.js` to the same URL plus `?k=<encoded key>`, with the boot script's `nonce`;
2. one stylesheet link per name in `data-css`, each with an `onerror` that removes the link quietly (a sheet that is not installed, such as `accounts.css` before P4b merges, breaks nothing);
3. `<script type="module" src="/ops/assets/js/main.js?k=…">`, with the same `nonce`.

With no key it adds no `k=`. The names come from its `data-modules` and `data-css` attributes. A test checks that every `.js` under `skill/assets/ops/js/` plus the generated `status`, `accounts-panel` and `accounts-model` is in `data-modules`, and every `.css` under `skill/assets/ops/` plus `accounts` is in `data-css`; anything left out would load without `?k=` and get 404.

**Where the key appears.** Only in: the import map, the resource URLs the boot script writes (stylesheets and the main module), the stylesheet URLs `main.js` adds with `fmt.withKey`, every `fetch` and `EventSource` URL (`fmt.withKey`), and the `href` of links between views, which are built with `fmt.withKey` so a plain browser or wallboard keeps the key when it follows them. `Referrer-Policy: no-referrer` keeps it out of any `Referer`. It is never rendered as visible text, logged, put in `localStorage`, or sent to another origin.

## Owner exception (granted in AGENTS.md §7)

P1's exception covered `/events`, `/history` and `/snapshot` only. The P4 owner exception also covers these GET routes, each behind live.py's existing Host and `?k=` checks. LP2 wires the built routes only; `/rollups` remains unbuilt and returns 404.

| Route | Status |
|---|---|
| `/ops` | built (this file) |
| `/view/machines`, `/view/pipeline`, `/view/graph`, `/view/terminal`, `/view/accounts` | built; `/view/terminal` is only a static link to the terminal origin (D44 a), never a terminal host (D46 b) |
| `/ops/assets/<name>.css`, `/ops/assets/js/<name>.js` (and the generated `status.js`) | built |
| `/accounts.json` | wired in LP2; LP3 enables the feed at server startup while imports remain disabled (`docs/p4b-accounts.md`); same early-return wiring as above |
| `GET /rollups?host=<host_id>&res=60\|900&since=<bucket>` | **proposed, not built** |

**Proposed `/rollups`** (for machine sparklines; until it exists the page shows current values only):
- `host` must match the host_id pattern `[a-z0-9-]{1,32}`; `res` must be `60` or `900`; `since` is an integer bucket start in epoch seconds, at least 0 (default 0). Anything else returns 400; no store returns 404, as for the other hub routes.
- Reply: `{"host": "<host_id>", "res": 60, "rows": [[bucket, cpu_pct, mem_pct, load1, n], ...]}`, rows with `bucket > since` in ascending order, at most 1440 rows, straight from the hub's `rollups` table (null columns stay null).
- Read-only, never holds `live.LOCK`, same headers as `/history`.

## Tests

```
mkdir -p .tmp/t2 && TMPDIR="$PWD/.tmp/t2" python3 -I -m unittest discover -s tests -t . -p 'test_ops_routes.py' -v
```

`tests/test_ops_routes.py` also runs the snippet above from this file against a fake handler, so keep it the first `python` block.

`tests/test_ops_wiring.py` drives the real `live.Handler` with fake transports and synthetic state, without sockets. It covers every page and installed asset, authentication, raw invalid paths and escaping symlinks, per-response nonce/body matching, import-disabled accounts and refresh, and the unchanged classic and P1 responses. LP3 startup tests in `tests/test_accounts_feed.py` cover the enabled feed with a fake runner and fixed cwd.
