# iOS native research · one Codex lane per page (lead, 2026-12-07)

For: six Codex research sessions, three on the Charlie and three on the Bravo, started by the lead at the owner's request. The owner asked for research lanes that find "all of the translation to swift for the implementation we have so that we have a starting point". The lanes must "cite sources and exact snippets", so the lead has a good entry point and can verify the results easily.

**Owner decision (2026-12-07):** once the current list finishes, Lab Ops becomes a native iOS app. Everything is SwiftUI, with no web view rendering. It uses the iPhone Duo's hardware and both screens where possible. The backend stays as it is: the Delta hub and its feeds, the collectors, the hooks and the terminal gateway. This research is the starting point. It does not decide the design; the owner does, through the lead.

## Lanes

| Lane | Machine | Page | Read first (this clone) |
|---|---|---|---|
| `ios-machines` | Bravo | Machines | `skill/assets/ops/js/machines.js`, `machines.css`, `derive.js`, `store.js`, `feed.js`, `tiers.js`, `fmt.js` |
| `ios-pipeline` | Bravo | Pipeline | `pipeline.js`, `pipeline.css`, `panels.js`, `panels.css`, `match.js`, `provenance.js`, `store.js` |
| `ios-accounts` | Bravo | Accounts | `accounts-model.js`, `accounts-panel.js`, `accounts-slot.js`, `accounts.css`, `docs/p4b-accounts.md` |
| `ios-runlog` | Charlie | Run Log and the page frame | `inspector.js`, `header.js`, `dock.js`, `views.js`, `ui-state.js`, `main.js`, `chrome.css`, `dock.css`, `index.html` |
| `ios-holo` | Charlie | Graph (Holo and Ring) | branch `p4/holo`: `holo-math.js`, `holo-layout.js`, `holo-view.js`, `holo.css`, `ring-layout.js`, `ring-view.js`, `legend.js`, `docs/p4-design.md` (Holo sections) |
| `ios-terminal` | Charlie | Terminal | `terminal-view.js`, `terminal/docs/decisions-t0.md`, `terminal/docs/decisions-t2.md`, `terminal/gateway/` (read only), `docs/briefs/t3-gateway.md` |

Every lane also reads `docs/p4-routes.md` (the routes and feeds), `docs/p1-design.md` sections 2 to 7 (the hub's data contract), `docs/p2-design.md` (the live events), the matching tests under `tests/js/`, and `skill/scripts/live.py` and `skill/scripts/hub_store.py` only for what the page fetches. Find the page's real files with `grep`, because this table may miss some.

## What each lane produces

Write `.tmp/research-ios/<page>/report.md` in your clone. The lead copies it back.

1. **Inventory of what we have.** Every visible element, interaction, state and data dependency of the page, from the code. Cite each item by `file:line` with a short exact snippet, at most 6 lines, in a fenced block. Include the feeds it reads (route, fields, refresh), its derived values and rules (stale, tiers, provenance), its keyboard, touch and gesture behaviour, its layout at the Duo sizes (382x562 outer, 704x786 and 786x669 inner; read the CSS media rules), and what its tests pin.
2. **The Swift translation, item by item.** For each inventory item:
   - the SwiftUI view, modifier, framework or API that does it natively;
   - a short Swift sketch, marked as a sketch, not tested;
   - a citation for every API you name: the Apple documentation URL, or a WWDC session URL with its year, plus an exact quoted sentence of at most 25 words from that page.
   - Mark anything you could not confirm in a source as **unconfirmed**. Never invent an API. If an API needs a minimum iOS version, give it with its source.
3. **Data and networking.** How the native app reads this page's feeds: URLSession, async/await, `AsyncSequence` for the event stream, decoding with `Codable`, caching and offline, the key or pairing it needs (today the web page sends `?k=`; say what a native client would do instead, and cite Keychain and App Transport Security for a tailnet HTTPS host). Cite each.
4. **iPhone Duo.** What the page could do folded, half open and open, on the outer and the inner screen. Cite Apple's documentation for size classes, resizable scenes and any Duo, posture or hinge API you find. If you find no source for a Duo-specific API, say so plainly rather than guessing.
5. **Logic to port and its tests.** The JavaScript logic (pure functions, reducers, layout maths) to port to Swift, with `file:line`. Name the JS tests that pin it, and how each would become a Swift Testing test (cite Swift Testing).
6. **Risks and open questions** for the owner's decisions, each in one line.
7. **Sources.** Every URL used, with the date you read it.

Keep the report factual and compact: tables where they help, no marketing. Quotes from sources stay short (at most 25 words each), always in quotation marks with the URL.

## Rules

- AGENTS.md applies. These are research sessions, not builders: change nothing tracked, run no git command that writes, and write only under `.tmp/research-ios/<page>/` in your clone.
- **Web access (owner, 2026-12-07):** only through Codex's built-in web search, to read public documentation (Apple developer docs, WWDC sessions, Swift.org, Swift Evolution, and well-known references). No downloads, no package installs, no other network use. Your sandbox still has no network for commands.
- Never read secrets or harness data: `.live-key`, `.env`, `lab-network/`, `.s/`, `.claude/`, `~/.claude`, `~/.codex`, `~/.gemini`, `~/.ssh`, shell history.
- No Xcode or Swift build is needed. These machines are Linux, so do not try one.
- Nothing personal in the report: no real hostnames, addresses, user names or home paths. Use the invented names the fixtures use.
- Finish by writing the report and repeating its section headings with one line each as your final message.
