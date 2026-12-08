# Account Info · per-machine accounts, usage and resets (lead, 2026-12-07)

Owner decisions, 2026-12-07 (from the Account Info workshop and the AI Panel research):

- **Placement.** Settings › Account Info: one panel per provider (Claude, ChatGPT/Codex, agy) with every meter and its reset countdown, plus a "signed in, by machine" table. This applies to the web app now and to the native app later.
- **Per machine.** Each machine reports its own signed-in accounts and usage. This amends P4b's D-A3, which allowed hub accounts only.
- **Codex.** Usage only, from Codex's own session data, which P1 already turns into `token.usage.rate_limits` events. The account shows "Account unavailable from this source". D-A2 stands: no app-server.
- **Status-line observers for agy and Claude.** Metadata only. The email is masked before anything is saved. The observer composes with the owner's existing Claude status line and never replaces it. Installing it is a separate step, machine by machine, with the owner's OK, like the hooks.
- **Unchanged:** D-A1, emails are masked and never revealed, with masking done at the source. D-A4's cadence applies: usage every 5 min, accounts every 30 min, jittered.

The research is in `.tmp/evidence/account-info/research-report.md`; the lead gives the lane a copy. Its sections 1 to 6 are the factual basis. Read the whole report, especially section 4 (the per-machine design) and section 6 (risks).

## Pass AI1 · collection: collectors, observers, hub (lane AI, Charlie)

Branch `p4/account-info`, base main as the lead names it. Python standard library, `python3 -I`, 3.9 syntax. Files:

- `skill/scripts/collector.py`;
- new `skill/scripts/account_reader.py`, the per-machine reader that runs the fixed commands;
- new `skill/scripts/statusline_observer.py`;
- `skill/scripts/hub_store.py`;
- `skill/scripts/accounts_feed.py`, only to share its parsers and mask;
- their tests;
- `docs/p1-design.md`, the contract amendment below.

1. **The contract (blocking).** Add one collector kind, `accounts.reading`, to `docs/p1-design.md` §4 and to the collector's `DATA_KEYS`. Its data:
   - `provider` (`claude`, `codex` or `agy`);
   - `source` (`command` or `statusline`);
   - `account`: `{state: signed_in | signed_out | unknown, email_masked?, plan?}`, where `plan` is an allow-listed tier word;
   - `meters[]`: each `{group, label, window, used_percent?, resets_at?}`;
   - `read_at` (when the reading succeeded);
   - `attempt_at`;
   - `error?`, a fixed category word only.
   Never raw output, account ids, organisation names, paths or conversations. The P1 privacy text gains one sentence: masked email and plan are allowed in this kind only.
2. **The reader (blocking).** It runs on each machine inside the collector, on its own worker thread, so it never blocks the sampler, the adapters or the heartbeat.
   - Commands: the existing fixed argv from `accounts_feed.py`, with the same parsers and the same mask.
   - Cadence: usage every 5 min, accounts every 30 min, jittered. Each command has a timeout, no stdin and its own working folder.
   - Output: completed readings become `accounts.reading` events through the collector loop, the only spool writer.
   - States: a confirmed signed-out result is `signed_out`, using Claude's documented `loggedIn: false` and exit code. Anything else uncertain is `unknown`. Never treat every non-zero exit as signed out.
   - Off by default per machine, through a config flag. The lead turns it on machine by machine.
   - Tag its own processes so they are left out of Agent Activity (AGENTS.md §7).
3. **The status-line observer (blocking).**
   - A tiny program the status line calls with its JSON on stdin. It writes one masked `accounts.reading` line to the inbox under the same rules as the hooks: 0700 inbox, 0600 file, `O_NOFOLLOW`, one write, a size cap, silent, exit 0. Then it gets out of the way.
   - For Claude it keeps `rate_limits.five_hour` and `seven_day` (used percent and reset). For agy it keeps `email` (masked at once), `plan_tier` and the `quota` buckets.
   - It never prints to the status line, never follows a path, and keeps nothing else.
   - The collector adapts these inbox lines like the hook lines.
   - Composing with an existing status line is the installer's job (lead, later), not this pass. The observer must simply be callable alongside it.
4. **The hub (blocking).**
   - Accept `accounts.reading`; re-validate the mask, the allow-lists and every meter.
   - Keep the latest reading per machine, provider and source.
   - Include those latest readings in `/snapshot`, so a page that loads late sees them without waiting for the next event.
   - Codex readings come from the existing `token.usage.rate_limits`. Show them per machine as `source: session`, account `unknown`.
5. **Tests.** RED first for every behaviour, with synthetic, invented values only. Every control gets a test that fails when it is broken. Mutation-sweep them yourself before handing off, and list them in the report.
   - Privacy: content and raw output never reach the inbox, spool or hub.
   - Readings: mask defence, each signed-in and signed-out state, timeouts, stale cache, an account switch (a new identity must invalidate the old usage pairing, or be marked uncertain), multiple machines, and unknown meters.
   - **Memory rule:** run every test command under `bash -c 'ulimit -v 6000000; exec timeout 600 …'`, at most two at a time.

**AI1 addendum (owner, 2026-12-07): read soon after a session starts.** When the collector sees a new agent session start on its machine (a `session.start`, or a hook `turn`/`tool` event from a session it has not seen), the reader schedules an account and usage reading for that harness within about a minute, instead of waiting for its next slot. At most one triggered reading per harness per minute, never more often than that, and never a process per agent; the hooks themselves stay untouched observers. Tests: a burst of session starts gives one reading; the floor holds; a trigger never blocks the collector loop. (Added while AI1 was building: it lands in AI1's review fix pass if not already in AI1.)

Report to `.tmp/lane-ai/report-ai1.md`.

## Pass AI2 · the Settings page (after P2b merges; written later)

Settings › Account Info as chosen in the workshop: provider panels with machine rows, every meter with percent used, reset countdown and absolute local time, reading ages, and the states from research §5 (pending, off, signed out, unknown identity, failure with the last good reading, unsupported, offline or stale, no plan limits). Plus the signed-in-by-machine table. The lead writes it once P2b lands.

## Pass AI1b · AI1 fixes from review 81 and the lead cross-check (lane AI, Charlie; lead, 2026-12-07)

Branch `p4/account-info-b`, base **main** (the lead names the hash), which now carries the P2 hooks merge (K2: the shared `lab_address.py`, Codex and agy inbox adapters, per-harness hook state in the collector, hook acceptance in the hub). AI1 itself (a676faa on `p4/account-info`, base ca7623d) did not rebase cleanly: 12 conflicts in `collector.py` and `hub_store.py`.

0. **Port AI1 onto main first (blocking).** Bring every AI1 change onto this base with `git show a676faa` and `git diff ca7623d a676faa` as the source (read-only git). Keep both behaviours: K2's per-harness hook state (`claude_hooks`, `codex_hooks`, `agy_hooks`) and AI1's `accounts_inbox` state; K2's adapter routing in `_clean_data` and AI1's `accounts.reading` validation; K2's hub hook acceptance and AI1's latest-readings table. Every K2 test and every AI1 test must pass on the ported tree before item 1 starts. Report each conflict and how you resolved it. Evidence: `.tmp/lane-ai/evidence/agy-81.md` (review 81: FAIL, F1 to F15; privacy clean) and `.tmp/lane-ai/evidence/xcheck-ai1.json` (lead cross-check; its confirmed ids are below). Read both in full. Production fixes are authorized for items 1 to 6; answer the six questions for each, RED first. Same files as AI1.

1. **A confirmed sign-out stays signed out (F1, cross-check states AI1-X1).** Claude's documented `loggedIn: false` with its exit code is `signed_out` with no meters, whatever the usage command does. After a confirmed sign-out, do not run the usage command until the next identity reading says signed in.
2. **Codex limits are never replaced by an older session's (cross-check states AI1-X2).** The hub's codex/session reading follows the newest observation, not the highest `host_seq`: keep the reading whose rate-limit observation is newest, carry that observation time as `read_at` (never the poll time), and never let a reading whose `resets_at` has passed replace a current one. If the collector cannot tell when the limits were observed, say so in the report and use the rollout's own event time.
3. **Shutdown stops the running command (cross-check threading AI1-X1).** On collector exit, signal the reader to stop, kill the running command's whole process group, and join the reader thread with a bound.
4. **Commands run in their own process group (cross-check threading AI1-X3).** Start each command in a new session or group; the timeout, cap and shutdown paths kill the group; every process in that group is excluded from Agent Activity.
5. **The reader never holds the shared lock during a slow call (F13, cross-check threading AI1-X2; the brief requires that the reader never blocks the sampler).** Compute `start_key` outside the lock.
6. **Smaller fixes:** a confirmed logout or a failed identity reading emits `read_at: null` when no observation is included (F12); the hub refuses, rather than repairs, a Codex `command` reading with an account and a `signed_out` reading with meters (F11); a `weekly_scoped` row without a model name fails closed as unsupported instead of becoming a second "all" meter (cross-check states AI1-X3); `mask_email` and `MASK_RE` agree, and RFC 3339 fractional seconds parse on Python 3.9 (F14); a step-back clock never drops a failure reading (cross-check threading AI1-X4).
7. **Every named control fails a test (F2 to F10, F15).** The mask pattern (multi-character prefixes, `*` masks, one-character and numeric TLDs), the reader's and the collector's `clean_account_reading` calls, the hub's mask re-validation with near-miss masks, the command deadline (real enforcement, not a mock), cache invalidation on identity loss and logout, the `(host, provider, source)` key, the reader's strict boolean, `fchmod` on an existing inbox file, and the AccountsInbox symlink and line-cap tests in their own file. Show each mutant and the test that kills it.
8. **The AI1 addendum: read soon after a session starts.** As written at the end of Pass AI1. The hooks are now live on every machine, so a hook event from a session the collector has not seen counts as a start.

Tests and rules as in AI1, including the memory rule and Python 3.9 syntax. Report to `.tmp/lane-ai/report-ai1b.md`.

## Pass AI1c · AI1b fixes from review 90 and the lead cross-check (lane AI, Bravo; lead, 2026-12-07)

Base AI1b as committed (22769b2, rebased on main; the lead names the hash). Evidence: `.tmp/lane-ai/evidence/agy-90.md` (review 90: FAIL, F1 to F14; privacy clean, port sound) and `.tmp/lane-ai/evidence/xcheck-ai1b.json` (lead cross-check). Production fixes are authorized for items 1 to 4; six questions for each, RED first. Same files, plus one new test file under `tests/js/` for item 3's page check (no page code changes).

1. **Never signal a reaped command's group (review F11, blocking).** Kill the command's group only while its leader is unreaped (before `wait` returns, or when `returncode is None`); after a normal exit, signal nothing. On macOS a zombie-only group answers `killpg` with EPERM: treat it like ESRCH, never let it escape `close()` (cross-check threading XC-AI1b-1). Shutdown still kills every live group and joins the thread within its bound.
2. **The collector never fails on a process id (review F9, cross-check threading XC-AI1b-2, blocking).** `CommandRunner.ignored(pid)` must not raise for any pid (out of range, another user's, gone): catch `OverflowError`, `PermissionError` and `ProcessLookupError`, and skip the `getpgid` call when no command group is active. A malformed Claude register entry is dropped like before AI1, and sampling continues.
3. **No reading is dated 1970 (cross-check XC-AI1b-3 and XH3, blocking).** A Codex rollout line with no valid timestamp must not change the meaning of the existing `token.usage` envelope `ts` for the page: keep the envelope `ts` as before AI1b (the poll time), and carry the source observation time separately in the data (for example `observed_at`, null when unknown) for the hub's ordering and `read_at`. Contract text in `docs/p1-design.md` updated to match. The page's existing Codex card must never show an epoch-0 reading (test through `store.js` and `accounts-model.js` with the real envelope).
4. **Smaller production fixes:** the hub marks a Codex reading `error: "unsupported"` when it drops a meter it cannot express, instead of silently storing the rest (cross-check states XC-AI1b-2); a symlinked observer, collector or reader finds its sibling modules through the real path, as `lab_address.py` does (F10); `account_time` refuses pre-1970 stamps (F13); `seen_sessions` is bounded like `CommandRunner.pids` (F14); remove the unreachable Codex branch (F14).
5. **Every named control fails a test (F1 to F8, F12):** unknown agy window in a known group; Codex `email_masked` under `unknown` refused; meter window bounds, boolean window and `resets_at` ceiling; disabled agy bucket marked unsupported; the observer's `S_ISREG` FIFO guard (a real FIFO, Linux and macOS); `mask_email`'s alphanumeric initial guard; the hub's Codex meter bounds and the `resets_at == now` boundary; `accounts_inbox` state validation, the Claude/agy-only inbox allow-list and `_decode`'s kind check; the hub's `harness == "codex"` guard. Show each review 90 mutant (M80, M83 to M86, M88 to M102) and the test that kills it.

Tests and rules as in AI1, including the memory rule and Python 3.9 syntax. Report to `.tmp/lane-ai/report-ai1c.md`.

## Pass AI1d · the envelope test runs on macOS (lane AI, Alpha; lead, 2026-12-07)

Base AI1c as committed. Tests only. `tests/js/ops-account-info-envelope.test.mjs` starts its Python fixture through `bash -c 'ulimit -v …; exec timeout 600 python3 …'`. `timeout` does not exist on macOS and `ulimit -v` fails there (AGENTS.md section 5: never make tests depend on Linux), so the test fails on the Alpha with exit 127. Start the fixture with `spawnSync('python3', ['-I', '-c', generator], { cwd, encoding, timeout: 120000 })` instead, keep every assertion, and run the full Node suite. Report to `.tmp/lane-ai/report-ai1d.md`.

## Pass AI1e · kill review 92's surviving mutants (lane AI, Bravo; lead, 2026-12-07)

Base AI1d as committed (`fa91baf`, rebased on main). Review 92 (`.tmp/lane-ai/evidence/agy-92.md`) found the privacy and security code clean and no production bug; it failed only because tests let named-control mutants survive. AI1e is **tests only** in `tests/test_account_info.py` (another file under `tests/` only if a fixture truly needs it), with one exception, item 9. For each mutant: apply it in a scratch copy under `.tmp/lane-ai/`, show the full Python suite passing with it, add the assertion, then show the test failing against the mutant and passing on the real code. If a mutant cannot be killed without a production change, stop and report.

Blocking (review 92 F1–F8):
1. **F1** `hub_store.py:267`: assert that `events_since()` (and so `/events` and `/history`) carries `observed_at` as `None` for "private-marker", -1 and True, not only `snapshot()`.
2. **F2** `hub_store.py:392`: ingest a Codex reading with `observed_at` 0 and "1970-01-01T00:00:00Z" into an empty cache; it must be rejected.
3. **F3** `hub_store.py:387`: give each bad part its own fresh Store, or assert `read_at` advances on each good step, so `resets_at = -1` is caught on its own.
4. **F4** `accounts_feed.py:231` `MASK_RE`: at the wire, collector and hub checks, reject non-alphanumeric initials (`_•••@e•••.com`, `é•••@e•••.com`, `a•••@_•••.com`) and a 13-letter top-level domain; accept a 12-letter one.
5. **F5** `statusline_observer.py:85`: an isolated agy bucket with only `remaining_amount` marks the reading unsupported.
6. **F6** `collector.py`: `collector.run()` passes `accounts.ignored` to both `ClaudeRegister` and `sample_once` (put an ignored pid in the fake probe and the register), and a process group holding only ignored pids is dropped.
7. **F7** `collector.py:1154`: `collector.run()` polls the accounts inbox: a status-line file in `inbox/` comes out as a reading.
8. **F8** `account_reader.py:232`: two successful Claude components at different times give `read_at` equal to the older one.

Minor (do them too): F9 (the 4096 pid bound), F10 (no spawn after close), F11 (`current is None` counts as ignored), F12 (equal `read_at` replaces), F13 (`reset_in_seconds` above one year rejected), F14 (more than 64 quota keys rejected), F15 (Claude ISO `resets_at` rejected).

9. **F16, the one production change** (RED first, six questions): `collector.py` `_clean_data` checks `observed_at` on `token.usage` the way it checks `last_input_tokens`: only a finite number or `None` passes the spool.

Python 3.9 syntax; memory rule and test commands as in AI1c. Report to `.tmp/lane-ai/report-ai1e.md`.

## Pass AI1f · review 96's survivors and a condition sweep (lane AI, Bravo; lead, 2026-12-07)

Base AI1e as committed. Review 96 (`.tmp/lane-ai/evidence/agy-96.md`) found the privacy and security code clean (12 hostile probes) and killed every earlier mutant (64 of 64). Five new blocking and three minor mutants survive. **Tests only**, in `tests/test_account_info.py` (other files under `tests/` only if a fixture truly needs it). Before and after shown for each, as in AI1e.

Blocking:
1. **F1** `hub_store.py:254`: the hub accepts `adapter.unsupported` from `account-reader` and `account-statusline`: ingest one of each and assert both are stored.
2. **F2** `statusline_observer.py:110`: an inbox directory owned by another uid is refused (patch `os.getuid`), as `tests/test_lab_hook.py` does for the hook.
3. **F3** `statusline_observer.py:147`: the retirement race: the inbox file renamed to `.draining-*` and recreated before the lock is taken: the line goes to the new file, not the retired one.
4. **F4** `statusline_observer.py:149`: a sibling append between open and lock, then a short write: the rollback keeps the sibling's line.
5. **F5** `hub_store.py:409`: an older `host_seq` in the same epoch never replaces a newer `latest_accounts` row.

Minor: **F6** NaN or Infinity anywhere in status-line stdin is refused; **F7** an empty payload writes nothing; **F8** `account_time` refuses a value longer than 64 characters.

9. **The sweep, so the next review finds nothing new.** For every condition the AI1 to AI1e commits add or change in `statusline_observer.py`, `accounts_feed.py` and the account code in `hub_store.py`: flip each boundary, negate each comparison, drop each `&&`/`and`/`or` operand and each clause of a SQL `WHERE`, replace each early return or raise with fall-through. Any mutant that survives the full Python suite and is not equivalent gets a test that kills it. List every mutant in the report as killed, killed by your new test, or equivalent (one-line reason). `account_reader.py` and `collector.py` are out of the sweep (reviews 90 to 96 mutated them heavily).

Memory rule: run Python as `bash -c 'ulimit -v 6000000; exec timeout 600 python3 -I -m unittest …'`; the Node envelope test file runs directly under node with the same wrapper. Python 3.9 syntax. Report to `.tmp/lane-ai/report-ai1f.md`.

## Pass AI3 · account readings work on every machine (lane AI; full bar)

Owner, 2026-12-07: account reading is on, on every machine. The lead's live check (shapes only, no values recorded) found two faults.

1. **Claude's 5-hour meter is now labelled `session` (blocking).**
   - In Claude Code 2.1.337, `claude -p /usage` reports `rate_limits.limits[].kind` as `session`, `weekly_all` and `weekly_scoped`. `session` (group `session`) is the rolling 5-hour window: its `resets_at` was about 4.7 hours away in the lead's check.
   - `account_command_meters` raises "unknown meter window" for `session`, so the whole Claude usage reading becomes `unsupported` on the Bravo and the Charlie. The older 2.1.332 on the Delta still says `five_hour`.
   - **Fix:** map `session` to window `5h`, and keep every existing kind. Any other unknown kind still refuses the reading.
   - Add an invented fixture in the new shape: the `usage_report.rate_limits` object with `limits[]` holding `group`, `is_active`, `kind`, `percent`, `resets_at`, `scope` and `severity`, and an `extra_usage` object whose fields may be null. Use made-up values only.
2. **The Macs cannot find `claude` or `agy` (blocking).**
   - The collector's LaunchAgent has `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. The programs live in `~/.local/bin` (claude, agy) and `/opt/homebrew/bin` (codex), so every command job exits 127 ("missing").
   - **Fix, in code, with no LaunchAgent change:** the fixed-command runner (`accounts_feed.subprocess_runner` and `account_reader.CommandRunner`) resolves the command name itself. It tries each directory of the process's PATH, then `$HOME/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in that order, and runs the first acceptable match by absolute path.
   - A candidate is acceptable only if:
     - its final target (after following symlinks, since `~/.local/bin/claude` is usually a symlink to a versioned file) is a regular file;
     - it is executable and owned by the current user or root;
     - it is not group- or world-writable;
     - its containing directory is not group- or world-writable.
   - Otherwise keep looking. If none is acceptable, the result is "missing", as today.
   - The `FIXED_COMMANDS` check on the command name and its arguments stays exactly as it is.
   - Linux behaviour is unchanged wherever PATH already finds the program.

Tests: RED first.
- Item 1: the new-shape fixture parses to three meters (5h, 7d all, 7d scoped), and an unknown kind is still refused.
- Item 2, in a fake home under `.tmp/lane-ai/`:
  - found on PATH; found only in `.local/bin`; found through a symlink;
  - refused when group- or world-writable, when owned by another user (patch `os.getuid` and `stat`), when a directory, or when the containing directory is writable by others;
  - PATH wins over the fallbacks;
  - none found gives 127 and "missing";
  - the runner never runs anything outside `FIXED_COMMANDS`.
- Your own condition sweep on both changes. Python 3.9 syntax.

Report to `.tmp/lane-ai/report-ai3.md`.

**After merge (lead):** install `account_reader.py` and `accounts_feed.py` on every machine, restart the collectors, and check that Claude and agy readings come back as ok.

## Pass AI3b · program lookup that cannot be steered (lane AI; full bar)

Base AI3 as committed (`cb2cab0`). Files: `skill/scripts/accounts_feed.py`, `skill/scripts/account_reader.py` and their tests. Review 112 failed AI3 on the lookup. Its scripts are in `.tmp/lane-ai/evidence/review-112/`: `security_probes.py` reproduces every finding, and `run_all_mutants.py` holds the mutants. Replay all of them. Production fixes need RED first and the six questions.

**Replace the lookup with this rule. Nothing outside it is accepted.**
1. **Search directories (F1, F2, F6).**
   - Every PATH entry that is an absolute path (starts with `/`) and contains no `.` or `..` component is searched. Every other entry is skipped:
     - empty entries (including leading, trailing and `::`);
     - `.` and `./`;
     - relative entries;
     - anything starting with `~`.
   - When PATH is unset, use `os.defpath` under the same rule.
   - Then the fallbacks: `<home>/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`. `<home>` is `pwd.getpwuid(os.getuid()).pw_dir`, never `$HOME`. It must be absolute; if it is not, or the lookup fails, that fallback is skipped.
2. **A candidate is trusted only if its whole chain is (F3, F4, F5).**
   - The candidate is `<dir>/<name>`, and `name` must be one of the fixed command names (F7: `resolve_command` refuses any name containing `/` or equal to `.` or `..`).
   - Use `lstat` on every path component from `/` to the candidate, including each symlink itself, and on every component of each symlink's target, following hops one at a time up to a small limit (for example 8). Each directory and each symlink in that chain must be owned by root or the current user and not group- or world-writable.
   - The final target must be a regular file (FIFOs, devices, sockets and directories are refused), executable, owned by root or the current user, and not group- or world-writable.
   - Execute the final resolved absolute path; never look it up again by name.
   - Any doubt (a stat error, too many hops, a loop) skips that candidate. When nothing is trusted, the result is 127, which reads as "missing".
3. **F8.** Keep `ValueError` in the error handling, and add a test that reaches it, such as a NUL byte in a path, through the public function.

**Tests (RED first):**
- every probe in review 112's `security_probes.py`, plus a FIFO candidate (F5) and an unset PATH (F6);
- a planted executable in the current directory under each bad PATH shape is never run;
- a foreign-owned `0755` parent directory, and a symlink or intermediate hop owned by another user, are refused (patch `os.getuid` and `lstat`);
- the real-world layout still works: `~/.local/bin/claude` as a symlink to a versioned file under the user's home, all owned by the user, in `0755` directories.

Run your own condition sweep. Report to `.tmp/lane-ai/report-ai3b.md`.

**AI3b stop 1 resolution (lead, 2026-12-07).** The builder is right: a symlink's own mode bits are not meaningful (`0777` on Linux), so they are not checked.
- **For a symlink in the chain:** check only that its owner (`lstat` `st_uid`) is root or the current user. Its containing directory is already checked by the directory rule, which is what stops anyone else from replacing it.
- **Everything else stays as written:**
  - directories: owner root or the user, no group or world write;
  - the final target: regular file, executable, owner root or the user, no group or world write;
  - absolute search directories only, and the pwd home;
  - the hop limit.
- **Test both directions:** a symlink owned by another user is refused even in a safe directory, and a user-owned symlink with mode `0777` in a `0755` user-owned directory is accepted.

## Pass AI3c · the home lookup is tested against the real uid (lane AI; full bar; tests only)

Base AI3b as committed (`ca3bcaf`). Files: `tests/test_account_resolution.py` only. Review 117 found the code correct. Its scripts are in `.tmp/lane-ai/evidence/review-117/`; replay them.
1. **F1 (M107, blocking).** Patch `os.getuid` to a fake uid, and `pwd.getpwuid` to a table mapping several uids, root included, to different absolute homes, each holding a trusted `.local/bin/claude`. Assert that the lookup uses the current uid's home only. Replacing the uid with 0 or any constant must fail.
2. **F2.** Test a group- or world-writable `/` directly. Patch `lstat` on the root path: the candidate is refused.
3. **F3.** Test a PATH entry with a middle `/./` component (`/a/./b`): it is skipped.
4. **F4** is equivalent: no work.

Report to `.tmp/lane-ai/report-ai3c.md`.

## Pass AI3d · Claude and agy readings on every machine (lane AI; full bar)

Base main at the commit named in your start message (AI3 to AI3c merged as `b825b09`). Files: `skill/scripts/accounts_feed.py`, `skill/scripts/account_reader.py`, their tests under `tests/` and invented fixtures under `tests/fixtures/`. Production fixes need RED first and the six questions.

After AI3c was installed on all five machines, agy reads ok on three and Claude on none. The lead's live check (shapes and exit codes only, no values recorded) found four causes:

1. **The Mac LaunchAgent has no `USER` or `LOGNAME` (blocking).** launchd starts the collector with only PATH and a few XPC variables. Without `USER`, `claude auth status --json` cannot find its Keychain login and reports signed out (exit 1, `loggedIn: false`), and `/usage` carries no usage report, so the reading is "unsupported". With `USER` and `LOGNAME` set to the account name, the same commands report signed in and return the report.
   - **Fix, in code, with no LaunchAgent change:** both runners (`accounts_feed.subprocess_runner` and `account_reader.CommandRunner`) start the child with the inherited environment plus `USER` and `LOGNAME` set to `pwd.getpwuid(os.getuid()).pw_name`. If that lookup fails, the environment is passed unchanged. No other variable is added, removed or changed.
2. **The scoped weekly meter is labelled "Fable" (blocking).** Claude Code now reports `weekly_scoped` with `scope.model.display_name` "Fable", and `clean_account_reading` refuses the whole reading because "Fable" is not in `METER_LABELS`. Add "Fable" and "Claude Fable". Every other unknown label is still refused.
3. **Ubuntu user private groups (blocking).** On the Delta and the Bravo, `~/.local/share/claude`, its `versions` folder and on one machine `~/.local/bin` are `drwxrwxr-x`, owned by the user, with the user's own private group (same name as the user, no other members). The AI3b rule refuses any group-writable directory, so nothing is found and the reading is "missing".
   - **Rule:** a directory or final file with the group-write bit set is trusted only when all of these hold; otherwise the AI3b rule applies unchanged:
     - its group id equals the current user's primary group id (`pw_gid` of the pwd entry for `os.getuid()`);
     - `grp.getgrgid` of that id has the same name as the user;
     - the group's member list is empty or holds only the user;
     - no other passwd entry (`pwd.getpwall()`) has that id as its primary group.
   - World-write is never accepted. The owner rule (root or the user) is unchanged. Symlinks stay owner-only (AI3b stop 1). Any lookup error means not trusted.
   - On macOS the primary group is shared (`staff`), so nothing changes there; test that.
   - Work the group facts out once per `resolve_command` call, not per path component.
4. **mise shims (blocking).** On the Charlie, `claude` and `agy` are mise shims: symlinks to the root-owned `/usr/bin/mise`, which chooses the tool from its `argv[0]`. The runner executes the resolved target with `argv[0]` set to the full target path, so mise runs as itself and exits 2. With `argv[0]` set to the command name, the same file runs the tool correctly.
   - **Fix:** both runners execute the resolved absolute path (`executable=`) with `argv[0]` set to the fixed command name (`claude` or `agy`). There is still no second lookup by name: the file executed is exactly the one the chain check trusted.
   - The collector's own-pid ignore must still cover the child it started; test that.

**Tests (RED first):**
- Item 1: a fake program that records its `USER` and `LOGNAME`, run through each runner with both variables removed from the parent: it sees the pwd name. A failing pwd lookup passes the environment through unchanged. No other variable changes (compare the rest of the environment).
- Item 2: an invented fixture in the current shape (`weekly_all` with no scope, `weekly_scoped` with display name "Fable" and `surface: null`, `extra_usage` present) parses to two 7d meters; an unknown label is still refused.
- Item 3, with patched `lstat`, `os.getuid`, `pwd` and `grp`:
  - a private-group `0775` chain is accepted;
  - refused when the group has another member, when another passwd entry shares that primary group, when the group name differs from the user name, when the gid is not the user's primary gid, when world-writable, when the group lookup raises;
  - a shared primary group (the macOS `staff` case) still refuses group-write;
  - the real Ubuntu layout: `~/.local/bin/claude` as a symlink into a `0775` versions folder, all user-owned with the private group.
- Item 4: a fake multi-call program reached through a symlink named `agy` (and `claude`) sees its `argv[0]` basename as the command name; the executed file is the resolved path; nothing outside `FIXED_COMMANDS` runs.
- Replay review 122's scripts (`.tmp/lane-ai/evidence/review-122/`): every earlier security probe and mutant must still pass or be killed.
- Your own condition sweep on all four changes. Python 3.9 syntax.

Report to `.tmp/lane-ai/report-ai3d.md`.

**After merge (lead):** install both files on every machine, restart the collectors, and check that Claude and agy readings are ok on all five.

**AI3d stop 1 resolution (lead, 2026-12-08).** The builder stopped correctly: the Bravo sandbox denies `bind` on a Unix socket, so review 122's `security_probes.py` cannot run its socket-candidate probe there. Replay the script in a scratch copy with only that probe skipped, and list it under "Not run" with the reason. The reviewer and the lead run the whole script outside the sandbox. The repository's own tests must not need a real socket bind: patch `lstat` to report a socket where one is needed. Everything else in the pass is unchanged.

## Later · email reveal (owner, 2026-12-08)

Emails stay masked (D-A1). The owner confirmed that reveal comes later: one pass after the terminal wiring lands, showing the full address only to a passkey-authorized session. Not briefed yet.

## Pass AI3e · the argv[0] test runs on macOS (lane AI; full bar; tests only)

Base AI3d as committed (`0b1c9a9`). Files: `tests/test_account_resolution.py` only. On the lead's Mac (Homebrew Python 3.15 and the system 3.9), `test_multicall_symlinks_preserve_command_argv0_and_resolved_executable` fails in all four subtests. The fake multi-call program is a Python interpreter, and the macOS framework build re-executes itself through `Python.app`, so the child reports the interpreter path instead of `claude` or `agy`. The production change is correct. Tests must not depend on the OS (AGENTS.md §7).
1. **Always (blocking):** assert what each runner hands the OS. Patch the spawn function (`subprocess.run` for the feed, `subprocess.Popen` for the reader, or whatever each actually calls) and assert, for every fixed command, that `executable` is the resolved absolute target and `args[0]` is exactly the command name, with the fixed trailing arguments unchanged. These run on every OS.
2. **Native observation, where the platform allows it:** keep the real-child test, but first run a one-off feature probe (start the same interpreter with a known `argv[0]` through `executable=` and see whether it reports it). Skip with a clear reason only when the probe shows the interpreter rewrites `argv[0]`. Never skip by OS name.
3. Mutants: `args[0]` set to the target path, `executable` dropped, and the name looked up again by PATH must each fail item 1's test on macOS and Linux.

Report to `.tmp/lane-ai/report-ai3e.md`.

## Pass AI3f · review 126's gaps in the private-group rule (lane AI; full bar)

Base AI3e as committed (`9ff8345`, on top of AI3d `1a3e2ea`). Files: `skill/scripts/accounts_feed.py` (item 6 only), `tests/test_account_resolution.py` and other tests under `tests/`. Review 126 found the code's behaviour correct but these mutants of named controls surviving. Its report and `security_probes.py` are in `.tmp/lane-ai/evidence/review-126/`; replay them. Each new test must fail on its mutant.
1. **F1:** `test_private_group_versioned_symlink_layout_keeps_owner_only_links` fails under `umask 0000`, because `.local/share` keeps mode 0777. Set every directory the test creates explicitly. Run the whole resolution suite under umask 0000 and 0077 as well as 0022.
2. **F2 (M39, M100):** a rejected private group must trust no gid at all. Test rejected cases where the path's gid is 0 and where it equals the user's uid.
3. **F3 (M38):** a `grp.getgrgid` or `pwd.getpwall` error trusts nothing: test with group-writable paths at gid 0, the user's uid and the user's primary gid.
4. **F4 (M68, M69):** when `pwd.getpwuid` fails, nothing group-writable is trusted, whatever its gid, including the uid and `os.getgid()`.
5. **F5 (M51):** with a verified private group, a group-writable path owned by gid 0 is still refused.
6. **F6 (minor, production with RED first):** `_private_group` also requires a non-empty `pw_name`, at least one `pwd.getpwall()` entry that is the user (same name and uid), and treats an entry with the same name but a different uid sharing the gid as another user. Add the six questions.
7. **F7:** exact matches for the group name and members: `"LANEUSER"` and `"laneuser-extra"` are refused.
8. F8 is a nit, no work. F9 (the Fable labels in `docs/p1-design.md`) is the lead's.

Report to `.tmp/lane-ai/report-ai3f.md`.

## Pass AI3g · review 160's test gaps (lane AI; TESTS ONLY; full bar)

Base: main with AI3f merged. Review 160 (AI3f, PASS) found the code correct, but some mutants of named controls survive; they are listed in `docs/hardening-followups.md` under review 160.

**Files:** `tests/test_account_resolution.py` only. **No production change.** If a test shows a real defect, stop and report it.

Each new test must fail on its mutant and pass on main:
1. **F1:** a rejected private group returning `os.getgid()` (patch `os.getgid` to a staff-like gid) is refused. Do the same for the lookup-error path in F3.
2. **F2:** a shorter prefix or substring of the user name is refused for both `gr_name` and `gr_mem` (for example `"lane"` and `"user"` for `"laneuser"`).
3. **F3:** a case variant in the `getpwall()` scan is not treated as the user: `"LANEUSER"` with the same uid, and with another uid sharing the gid.
4. **F4:** padded names (`"laneuser "`) are refused for `gr_name` and `gr_mem`.
5. **F5:**
   - an empty user name with an empty member list is refused;
   - with a verified private group, a path owned by the process gid (not the private gid) is refused.
6. **F7:** the five `pwd.getpwuid` stubs gain `pw_uid`.
7. **F6** (a duplicate user name with another uid and another primary gid, reached through `gr_mem`) is a design question about an invalid passwd file. Write a short note in your report; no change.

Report to `.tmp/lane-ai/report-ai3g.md`, with a table of each mutant and the test that kills it.
