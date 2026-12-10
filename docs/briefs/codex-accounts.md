# Codex usage per machine on the Accounts tab (owner decision 2026-12-10)

The owner noticed the Codex card shows the weekly window only while Codex runs on the Alpha, never for the Codex builders on the other machines. Asked how to show it, the owner chose **one Codex card per machine** ("Yes, per machine"). Codex reports no account identity (D-A2), so machines cannot be grouped by account.

The cause is the page, not the CLI. Every Codex turn on every machine writes `token.usage` with `rate_limits.primary`/`secondary` (`used_percent`, `window_minutes`, `resets_at`); the weekly window is `window_minutes: 10080`. The hub already keeps the newest one per machine and serves it in `/snapshot` as `hosts[<host_id>].accounts.codex.session`: a reading in the `accounts_feed.clean_account_reading` shape with `provider: "codex"`, `source: "session"`, `account: {state: "unknown"}`, `meters` rows `{group: "codex", label: "primary"|"secondary", window: <minutes, int>, used_percent?, resets_at?}`, `read_at` = `attempt_at` = the turn's `observed_at`, and optional `error: "unsupported"` (see `hub_store._account_latest`). The page ignores it: `accounts-model.js` `codexCard` reads only live `state.sessions`, which the store drops after 30 quiet minutes (`SESSION_AGE_MS`), so a builder's reading vanishes half an hour after its last turn.

## Pass CX1 (page only; page bar)

Files: `skill/assets/ops/js/{store,accounts-model,accounts-panel}.js` as needed, `skill/assets/ops/accounts.css` as needed, and their tests under `tests/js/`. No server change, no route, port, bind, Host or key change. `feed.js` needs no change (`token.usage` is already an SSE kind).

1. **Keep the readings per machine.** The store keeps, per machine (machine id through the snapshot's `machine_id` mapping only, as for `claudeAccounts`; a host with no machine is ignored), the newest Codex weekly reading: `{used_percent?, resets_at?, read_at}`.
   - From `/snapshot` `hosts[*].accounts.codex.session`: the meter whose `window` is `10080`; `read_at` from the reading.
   - From live and replayed `token.usage` events with `harness: "codex"`: the `rate_limits` part whose `window_minutes` is `10080`; `read_at` from `data.observed_at`, else the envelope `ts`.
   - A reading never replaces a newer one (compare `read_at`). Validate every number the way the hub does (`used_percent` 0 to 100, `resets_at` and `read_at` finite and positive); drop anything else. Keep nothing else: no session ids, no token counts, no free text. Drop machines that leave the host map, as `claudeAccounts` does.
2. **One Codex card per machine** with a weekly reading:
   - title "Codex", a machine line with the machine's display name, no account line (Codex has no identity);
   - one "Weekly window" meter with its reset time and colours as today;
   - "from the last Codex turn on <machine>, <age>" as today, in the stale colour already used for old readings when older than 15 minutes.
   - When the reading's `resets_at` has passed, the window has reset since that turn: show no percentage and the note "Weekly window reset · no Codex turn since" with the age line. Never show a used percentage from a window that has already reset.
   - Order: highest weekly use first, reset or unknown last, then the page's machine order.
   - No machine has a weekly reading: one Codex card with "No weekly Codex reading yet", as today.
3. **Live sessions still count.** A Codex turn seen live updates its machine's card at once (it goes through item 1). Context per session (the Codex rows of the "Tokens & context" list, from `state.sessions`) is unchanged.
4. **Everywhere the cards show.** The Machines › Accounts view, `/view/accounts` and the `/ops` panel use the same cards. The header chip is unchanged (it shows Claude).
5. **Nothing personal.** Fixtures use invented machines (`alpha`, `beta`) and invented times and percentages.

Failing tests first: snapshot readings kept per machine (only the 10080 window; a 300-minute-only reading gives no card); live `token.usage` updates the machine's reading; an older reading never replaces a newer one, from either source; invalid numbers dropped; unmapped hosts ignored; two machines give two cards in use order; a reset window shows the reset note and no percentage; the stale age colour; no readings gives the single "No weekly Codex reading yet" card; a builder reading older than 30 minutes still shows (the bug); the Claude and agy cards and the Codex context rows unchanged. Run JS test files directly (`node tests/js/<file>`); the lead runs the full `node --test` before merge.

Sizes: 786×669, 669×951, 382×562 and 1440×900; the lead checks them visually and on the Duo.
