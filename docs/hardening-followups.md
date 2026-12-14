# Hardening follow-ups

Test gaps that reviews found in code they judged correct. Under the owner's "use first, harden later" rule (AGENTS.md §9, 2026-12-08), these no longer block a merge. One consolidated hardening pass, on the full bar, works through this list before the terminal is opened beyond the owner's own devices. Each entry names the review and where its reproduction is kept.

## Device registry (`terminal/gateway/internal/device`)

- **Review 124** (T2e-e, merged): F1–F9. Behaviour tests do not yet catch these ordinary-Go splits:
  - BeginEnrollment's session call moved outside the lock, and a grant inserted after Kill (M01, M02);
  - a split Kill (M27);
  - AddDeviceKey challenge reuse (M19);
  - FinishEnrollment committing after Kill without a recheck (M06);
  - AddPasskey and AddDeviceKey committing after Revoke or Kill, and the device-key cap under contention (M14, M17);
  - uniqueness split across two borrows (M07, M15, M18);
  - the StepUp sign-count split caught only 2 runs in 10 (M69);
  - Revoke writing its flag through an escaped pointer (M34, M40);
  - the challenge cap, Reset and other-revoke session placement (M03, M25, M43).
  
  **Closed by T2e-f** (merged 2026-12-08): every listed mutant is killed 10 of 10, plain and loaded, except two M17 invalidation subcases at 9 of 10 (open). T2e-f itself was not reviewed; the hardening pass reviews it.

## Account readers (`skill/scripts/accounts_feed.py`)

- **Review 126** (AI3d and AI3e, merged): F1–F7.
  - F1: a resolution test fails under umask 0000.
  - The private-group rule's fallbacks are not pinned by tests: a rejected group or a lookup error falling back to gid 0, the uid or `os.getgid()` (M39, M100, M38, M68, M69), and gid 0 trusted alongside a private group (M51).
  - F6 (minor): `_private_group` should require a non-empty name and a self-match in `getpwall()`, and should treat a same-name entry with another uid as another user.
  - F7: exact matching for group names and members.
  
  The brief for pass AI3f in `docs/briefs/account-info.md` lists the fixes.
- **Review 160** (AI3f, PASS; agy on Gemini, checked by the lead): every review 126 mutant and every F6 condition is killed. Test gaps left:
  - F1: `_private_group`'s rejection returning `os.getgid()` survives; the rejected-group tests never check the process gid.
  - F2: shorter prefix or substring matches for `gr_name` and `gr_mem` survive; F7 tests only longer names.
  - F3: case-insensitive `pw_name` checks in the `getpwall()` scan survive.
  - F4 (minor): `.strip()` on `gr_name` or `gr_mem` survives.
  - F5 (minor): an empty member list with an empty name, and `os.getgid()` beside a verified private gid, are untested.
  - F6 (minor): a duplicate user name with another uid and another primary gid still passes through `gr_mem` (an invalid passwd file).
  - F7 (nit): five `pwd.getpwuid` stubs lack `pw_uid`.

  Pass AI3g (tests only) takes these.
- **Review 168** (AI3g, PASS; Claude review agent): all 15 named mutants are killed on macOS and Linux and on Python 3.9 and 3.15.
  - R168-1 (minor): a group named after the uid string survives (no test uses `group_name="12345"`).
  - R168-2 (nit): skipping empty `gr_mem` entries survives.
  - R168-3 (nit): reading the name from `USER` survives, because setUp clears the environment.
  - Flake (older than this pass): `test_unsafe_containing_directories_are_skipped` can hit `run_both`'s 2-second timeout under load.

## Pairing codes (`internal/device/pairing.go`)

- **Review 127** (T2f, merged, PASS):
  - F1: no test asserts that a newly paired session is not stepped up.
  - F2: the constant-time scan test would accept an extra `==` beside the compare.
  - F3: split-lock and session-outside-lock mutants of mint, redeem and finish survive plain tests. They need T2e-f-style queued-contention tests.
  - F4: issuer revocation is not tested against other issuers' codes and grants.
  - F5: a partial failure count is not tested across Kill or Reset.
  - F6: the paired device's clone and ID tombstone are untested.
  - F7: the mint lockout boundary and some defence-in-depth rechecks are untested.
  - F8: some audit reason mappings are untested.
  - F9 (nit): deferred audit after a seam panic.

## Terminal page (`terminal/web/`)

- **Review 129** (W2, FAIL on F1; F1 and F2 fixed by the lead in 7abeae2, re-reviewed):
  - F3: if the first `/api/me` fails with a network error, "Continue" sends an enrollment with an empty code instead of retrying.
  - F4: an `endShell` that finishes after `pagehide` can overwrite the saved tabs with an empty list.
  - F5: test gaps: `cache: 'no-store'`, null credentials, missing `credentials.get`, malformed error JSON, server option overrides; key-bar scroll-to-bottom from scrolled up; writes after dispose; killed-mode UI; machine colour class; key-bar `preventDefault`.
  - F6 (nit): the symbol keys put backtick and backslash in the other order from the brief.
- **Review 130** (lead fixes, FAIL: F1 was fixed by 7abeae2, which review 131 confirmed; F2 was real machine names in a test, fixed by rewriting that unpushed commit):
  - F3: no test checks the short tab text and full title on the rendered tab buttons.
  - F4: the layers test does not check that `#latest` is positioned, or its order against `#panel`.
- **Review 131** (review 129 fixes, PASS):
  - M1: a `z-index` above 5 on `.terminal-frame` would paint it over `#panel` and still pass the layers test.

## Gateway wiring (`terminal/gateway/cmd/labterm`, `internal/api`, `internal/admin`, `internal/shells`)

- **Review 128** (W1, FAIL on F1–F6; the lead fixed all six in 8671d05, re-reviewed as review 133):
  - F7: `/ws` rechecks (fresh step-up, shell exists, extra query parameters), the challenge grant restriction, `addPasskey` freshness, ticket cleanup on session end, canonical base64url, revoked devices in `GET /api/devices`, unknown JSON fields and `Touch` on HTTP routes all survive mutation; a cross-session ticket on `/ws` has no test.
  - F8: no tests for skipping hidden files and folders, the asset size and count caps, or symlinked subfolders.
  - F9: the admin owner check on the folder has no test.
  - F10: `Attach`, `End` on a missing shell and duplicate `Create` have no unit tests.
  - F11: `Counts()` after revocation and the state folder's owner check have no tests.
  - F12 (nits): a 204 reply carries a JSON content type; any `MintTicket` error maps to 409; admin replies are matched by the prefix "error" rather than "error "; assets could be read through `os.OpenRoot`.
  - The lead's fix adds: `main.go` passing the audit log to the API has no test of its own.
- **Review 133** (review 128's fixes, PASS):
  - R133-1: the terminal's input path ignores `Touch`'s result; a session ending in the narrow window before `Close` lets one write through. Make `touch` return a bool and refuse when it is false.
  - R133-2: the JSON refusal test does not cover the bridge's refusals or the gate's 400, 413 and 415.
  - R133-3: no test that output alone does not refresh idle, or that a resize does.
  - R133-4: no test of a mismatched peer uid through `handle()`.
  - R133-5: the gate audit test checks only that something was logged, not the event's kind and reason.
  - R133-6 (nit): `jsonErrors` has no guard against a second `WriteHeader`.
- **Review 134** (W3 pairing, FAIL on F1–F3; the lead fixed F1–F5 in the next commit, re-reviewed as review 136):
  - F6: no tests for switching between the shells, tabs and devices panels while a countdown runs, or for a cancelled or failed in-place unlock.
- **Review 136** (W3 fixes, FAIL on F136-1 to F136-3; fixed by the lead, re-reviewed as review 137):
  - F136-4: the "newer panel" test never opened a newer panel (review 137's reopened-panel test now does).
  - F136-5: no test that a tap works again after a failed mint or a cancelled unlock.
- **Review 137** (W3 fixes, PASS):
  - F137-1: an abandoned pairing request's error can still show a banner over a newer panel.
  - F137-2: the reopened-panel test does not finish the abandoned request first, so clearing the guard unconditionally survives.
  - F137-3 (nit): the page-leave test does not fire `pageshow` afterwards.

## Gateway shells (`internal/shells`)

- **Review 135** (W4 tmux status width, PASS):
  - W4-1: the ignored `set-option` error path has no test.
  - W4-2: the early return when `new-session` fails has no test.
  - W4-3 (nit): an explicit valid name is not exercised for the `set-option` argv.
- **Review 139** (W6 in-app signing, PASS):
  - F1: the default bridge lookup (`webkit.messageHandlers.labDeviceKey`) is untested; every test injects it.
  - F2: a cancelled `pair()`, the default label and the in-app fetch options are untested.
  - F3: the in-app form submission is not exercised; `kind-setup.checked` has no extra in-app guard.
  - F4 (nit): `inApp` checks for the handler object, not for its `postMessage`.
- **Review 141** (W6 key reset, PASS):
  - F1: the key-reset test does not check non-Error rejections.
  - F2: the key-reset UI test does not cover the in-place unlock path or field states.

## Lab Ops app (separate repository, commit 961117a on `terminal-app-key`; Claude fallback reviewer, PASS)

- N1: a key made during a biometric lockout leaves an older saved fingerprint state in place (matters only on a phone restored from a backup).
- N2: the signing path ignores `delete`'s result and reports `reset` even if the delete failed (one compiler warning).
- N3: a failed Settings reset shows nothing, and a reset never revokes the old public key on the gateway; revoke the old device from another device after pairing again.
- T1/T2: `SecureEnclaveSigner`'s save, compare, delete and `reset()`, and the Settings reset, have no tests; the fingerprint-change reset needs one check on a real phone.
- **Review 140** (W5 app-key routes, PASS):
  - F1: the API layer does not test a register proof or a wrong-origin proof on `/api/stepup/key` (the registry tests do).
  - F2: base64url checks in `stepupKey` and the key and signature checks in `finishKey` survive mutation.
  - F3: the unlock test does not check that the old session ends, the exact `stepUpUntil`, or the paired device ID.
  - F4: no API-level tests for authority confusion, replay, another device's key or duplicate-key re-pairing.
  - F5 (nit): the new routes are missing from the 401 and method matrices.

## Sign-in again and saved devices (W7, W8)

- **Review 142** (W7, FAIL on F1–F3; fixed by the lead, re-reviewed as review 144):
  - F5: `decodeState` skips the WebAuthn credential-ID bounds, the passkey and key caps, and issuer checks.
  - F6: `loadState` uses Lstat then ReadFile rather than O_NOFOLLOW plus fstat.
  - F7, F8: sign-in, persistence, API and state-file test gaps (listed in review 142).
- **Review 143** (W8 page, PASS):
  - F1: a paired device's unlock screen still shows the "sign in with a code" banner (fix in the agents page pass).
  - F2: sign-in, flag, storage-key and text-size test gaps.
  - F3 (nit): a whitespace-only stored size clamps to 8. F4 (nit): the panel says "pt" while xterm uses CSS px.
- **Review 144** (W7 fixes, PASS):
  - M1, M2: sign-in refusal and persistence test gaps.
  - M3: `loadState` hardening (O_NOFOLLOW, full mode check) and tests for non-regular files and symlink replacement.
  - N1 (nit): the `Config.Saved` comment still says "empty for none"; `decodeState` checks only that a credential ID is non-empty.


## Terminal agents, T4 Phase A (`terminal/gateway/internal/{agents,agent,agentproto,shells,api}`, `terminal/web`)

Reports are kept in the lead's private review folder as `agy-<n>.md` (agy reviews) or in the lead's notes (Claude review agents 156 to 158).

- **Review 145** (hub H1, fixed in H2–H4): F5 `agent-remove` refuses names that start with "-" (no `--` escape); F6 `Remove` reports ok when saving `agents.json` failed; F7 tests for a removed agent reconnecting, stale step-up / reused ticket / idle expiry on agent `/ws`, `/agent/stream` refusals over WebSocket, and the HTTP enroll lockout, expiry and single use.
- **Review 147** (agent A1, fixed in A2–A3): F5–F11 tests for default TLS verification, redirect refusal on the WebSocket dials and enroll finish, a failed enroll finish, a bad stream challenge, an oversized stream frame, the state-folder and key mode matrix (0705, 0604, 0500, 0400, FIFO), a non-P-256 key and non-canonical base64url, and the exact 1008 close codes; F12 `run` with a missing `--state-dir` creates it; F13 a doubled `defer cancel()` and no D/X/Y check on caller keys.
- **Review 148** (H2): M1 `/agent/enroll` and `/agent/enroll/finish` answer 403/400 after Close instead of 503; M2–M7 surviving mutants (handshake place on a failed Accept, the 250 ms drop on Connect/Claim refusals, the stream handshake context, the wait for "ready", OpenStream's nil guard, BeginEnroll after Shutdown).
- **Review 149** (A2): F2–F7 tests for TLS verification, WebSocket redirect refusal, a non-P-256 key, custom dial hooks / HTTP/2 / proxies, a truncated oversized control frame, SIGTERM during a stalled stream, the stream cap across reconnects, and a trailing JSON value after the enroll answer.
- **Review 150** (H3): M1–M4 surviving mutants (FinishEnroll's clear-before-check, acceptAgent's cancelled-context refusal, the captured handshake context, the wait for "ready"); M5 `Remove` leaves the link in the map until `Close` relocks; M6 as 145 F5.
- **Review 151** (H4, PASS): M1–M5 surviving mutants in `request()` (the background send context, `forget()` on an already-cancelled caller, `l.Close()` on a real send failure, the send time bound, the caller context in the reply wait); N1 a stalled send can take up to twice RequestTimeout.
- **Review 152** (A3, PASS): F1 the heartbeat can race `closeWithin` and a clean hub close (a spurious ping-timeout log, a shortened close window); F2–F5 surviving mutants (resizes bypassing the queue, ignored Resize/Write errors, the 1 MiB bound, the heartbeat's WaitGroup and conn guard); F6 the writer may take a queued frame after `done` closes. A3 decision (lead): a full input queue (about a million characters waiting on a program that is not reading) ends the stream rather than throttling it.
- **Review 155** (shells, lead-verified; the reviewer's sandbox could not run Go): F1 trailing tab or CR on the last line under tmux 3.6 is not tested directly; F3 a non-numeric count prefix and bare lines are accepted for test fakes.
- **Reviews 146, 153, 156–158** (page): 146 F3 and 153 F4 test gaps (the machine argument of createShell/endShell in fixtures, the machine colour, one failing machine leaving the others usable, the picker hidden while shells() is pending, URL encoding, tab keys in readTabs/saveTabs); 146 F4 `parseTab` destructuring on an invalid key throws; 156 R4 a "+ new" whose create never answers blocks "+ new" for that session; 156 R7 a saved tab on a machine offline at restore is dropped; 157 K1 (CJK/IME users only, untested on a device) the Enter that commits a composition may run before the composed text arrives; 157 K2 Shift+Page Up/Down goes to the shell rather than scrolling the scrollback; 157 K3 Option/Ctrl+Backspace, Alt+Enter/Esc, Ctrl+/ and Ctrl+digits are left to xterm; 158 M1 revoking another device across a lock and unlock refreshes Devices in the new session; 158 M2 a "killed" error from a pending action after a socket-triggered lock shows "Unlock" until the next unlock attempt.
- **Same class, older gateway code:** `internal/wsterm` readInput writes to the PTY synchronously, as A1 did before review 149.

## Pipeline views, PW4 (`skill/assets/ops/js/{systems,circuit,board}.js`; page-only bar)

- **Review 159** (PW4, PASS; Claude review agent):
  - M1: when a Systems planet cannot be placed, its agents get no "+N" of their own. `cell.moonsMore` is computed and tested but never drawn (`systems.js`). The header counts and the keyboard list still have every agent.
  - M2: a worktree whose only linked agent is "off" shows as a Circuit pad reading "no agent", while the Board does not treat it as an orphan. The pad text checks `linksReported`, not `w.orphan`. The pad hatching is keyed on the first pad only, so a later orphan loses it.
  - M3: `failAt` uses the hub's event time without the Board's clamp to zero, so the Systems and Circuit failure flash starts late when the hub clock runs ahead.
  - N1 (nit): the new `flareAt` loop doubles the per-frame events-by-pulses cost in `buildBoard`.
  - N2 (nit): on a narrow, crowded Circuit board header, the loose-LED "+N" and the hidden-worktree "+N" sit side by side without a label.
- **Reviews 164 and 166** (PW4b; 164 FAIL on C1 and S1, both fixed in 49d6741; 166 PASS):
  - R166-n1 (nit): on the outer screen a crowded board can show only its header, with its loose agents counted in "+N more" but not drawn.
  - R166-n2 (nit): if no corner of a Systems cell is clear, the grouped "+N idle worktrees" label is not drawn. No case was found in 7518 scanned cells.

## Terminal hardening H5 (lanes HD, HA, HT; merged)

H5 closed the terminal entries above on the full bar, except for these, which are left for one tests-only pass.

- **Review 165 F7** (accepted by the lead): the two-layer `/ws` single-use ticket check (`Sessions.UseTicket` and the `a.tickets` delete) is defence in depth. Either layer alone still blocks reuse; removing both is caught.
- **Review 169** (HT round 2, PASS):
  - F1: `ParseUint` base 16 or base 0 mutants survive; add hex and `0x1` count lines.
  - F2: drain the echoed frame before asserting the read fails.
  - F3: a multi-digit or tab-prefixed count.
  - F4: the placement of `agentAcceptedHook`.
  - F5 (nit).
- **Review 171** (HA round 3, PASS): asset-walk mutants survive:
  - `OpenRoot` error turned into continue;
  - `sub.Stat(".")` swapped for `dir.Stat(name)`;
  - `f.Stat()` swapped for `dir.Stat(name)`;
  - `root.Stat(".")` swapped for `os.Stat(web)`;
  - the fstat size guard dropped;
  - the in-read size bound or `LimitReader` dropped;
  - N1: a swallowed `Lstat` error;
  - N2: `t.Fatal` in a goroutine.
- **Older than H5:**
  - `agentproto.go:128` uses `d.More()`, which accepts a trailing `}` or `]` after a valid frame;
  - `cmd/labterm --machine` defaults to `os.Hostname()`, which may not fit the page's tab-key pattern (the live hub passes `--machine`);
  - review 127 F9: audits still run after a seam panics inside the borrow.

## Header controls clear of the status pill, SA1 (`skill/assets/ops/{pipeline,dock,panels}.css`; page-only bar)

- **Reviews 172 and 173** (172 FAIL on B1, the Run Log strip wrapping, fixed in 1cf4fef; 173 PASS):
  - M3: some layout-model mutants survive: `.strip-t` given `flex:1 0 100%`, `#hdr` set to row-reverse, `.dk-tt` on its own line in the expanded view, `.stl` given `flex:1 1 auto`, and `white-space:normal` on status items.
  - M2 (older than SA1): the Pipeline view links are 36 px tall; the /ops expanded Restore and Collapse buttons are 30×27; Holo and Ring are 26 px.
  - N1: the Graph maximise button clears the corner zone by about 1 px at the short sizes.
  - N2: the /ops main header's Accounts chip and links sit in the corner zone at 1440 wide; the brief did not cover it.
  - M4 (owner's call): the Run Log page now hides "updated … ago" at 700 px and below, as the Pipeline page does.

## Ops page audit fixes, FP1 and FP1b (`skill/assets/ops/**`; page-only bar)

- **Reviews 174 and 177.** 174 failed FP1 on FP1-1, the reused Run Log rows losing `--c`; that was fixed in FP1b, and 177 passed.
- **FP1-2 (patch-html.js key handling):**
  - `data-act` and `data-ev` share one key namespace;
  - claimed keys are not removed on reuse;
  - duplicate sibling keys would move a node and drop the first sibling;
  - a hub reset and a new /history landing in one frame while a tap is held could attach the tap to the new event with the same id.
  - This is safe under today's invariants: event ids are monotonic, and the two attributes never share a container.
- **FP1-5:** the shared Refresh cooldown is not exercised with both the chip and the panel mounted.
- **FP1b-1:** keeping the painter-owned `style` on reused nodes can keep a stale `--c` when a node drops its `data-c` or inline style. Today's markup does not reach it: card meters always emit a colour, and Run Log rows always emit `data-c`. Fix by clearing the painted properties when `data-*` is removed, or by repainting after each patch.
- **FP1b-2:** a surviving mutant. No test checks that two slots with an invalid `fetchJSON` get separate sources rather than one shared sentinel.

## Server audit fixes, FS1 to FS1d (`skill/scripts/{live,hub_store,snapshot,chat,build}.py`, `agent-dash`, `skill/assets/template.html`; full bar)

- **Reviews 176, 179 and 180.**
  - 176 failed FS1 and FS1b on the chat reader (F1).
  - 179 failed FS1c on tag variants and on regex backtracking.
  - FS1d replaced the reader's matching with exact string checks, and 180 passed.
- **176 F3:** the `clean_procs` worktree pattern check is untested on the `snapshot.sane()` SSH path.
- **176 F4:** the `clean_procs` numeric bounds are untested:
  - n, procs, up and rss below 2^53;
  - the pid range;
  - cpu and quiet at or above zero;
  - cpu set to None.
- **176 F5:** the classic CSP directives are not pinned (frame-ancestors, font-src, img-src, style-src, connect-src), and neither is the nonce length.
- **176 F6:** the defaults `header_timeout = 10` and `max_connections = 32` are not pinned.
- **176 F7:** five launcher controls have no killing test:
  - the post-HTTP pid recheck;
  - the `our_pid` path match;
  - the key pattern check in `open_page`;
  - the `--up` listener pre-check;
  - `open.html` in `clean_run`.
- **180 F1:** the `<system-reminder` check inside the reminder body has no killing test.
- **180 F2:** the `_is_owner_text` and emptiness filters on mid-turn text are not tested.
- **180 F3:** no test covers case-changed tags, a case-changed phrase, or a malformed trailing close.
- **180 F4:** no test has two footer markers in one reminder (`find` against `rfind`).
- **180 F5, older than FS1:**
  - an AskUserQuestion tool_use with no id can make a later id-less tool_result an "answer";
  - non-dict `message` or `input`, or an unhashable `tool_use_id`, raises, which empties `/chat.json` for that read.

## Collector audit fixes, FC1 to FC1d (`skill/scripts/{collector,probe,accounts_feed,account_reader,statusline_observer}.py`; full bar)

- **Reviews 175, 182 and 183.** 175 failed FC1, 182 failed FC1b, and 183 failed FC1c and FC1d.
- **The owner merged FC after review 183 (2026-12-08).** The owner's words: "merge fc now fix in the next pass". FC fixes all ten audit findings and is strictly safer than what it replaced.
- **The next pass, FC2, has a settled direction:**
  - Never let the kernel parse a shebang. Run account commands only as a verified compiled interpreter binary, with the script as its argument. This closes 183 F1 to F3.
  - One privacy filter at `Spool.emit`, applied to every string field of every event. This closes 183 F5 to F8 and covers any field added later.
  - The observer home must have `realpath` equal to the given path, checked before any `makedirs`. This closes 183 F4.
- **Review 183 findings** (blocking ones go to FC2; the rest are test gaps):
  - F1 | blocking | Code defect (security bypass): `_trusted_interpreter` never checks whether the `env` executable itself (`words[0]`) has a shebang, allowing nested script execution of an untrusted interpreter 
  - F2 | blocking | Code defect (security bypass): `_trusted_interpreter` parses shebangs with `str.strip().split()`, which strips/splits on `\r`, `\x0b`, `\x0c`, `\xa0` and other Unicode whitespace that the Linux kernel (`binfmt_script.c`) treats as literal filename characters 
  - F3 | blocking | Code defect (security bypass): `_trusted_interpreter` accepts shebang lines up to 4096 bytes while Linux truncates shebang arguments at 255 bytes (`BINPRM_BUF_SIZE - 1`) 
  - F4 | blocking | Code defect (symlink bypass): `_open_home` strips only trailing `/` and runs `os.makedirs` before `lstat`/`O_NOFOLLOW`, so symlinks disguised with `/.`, `/..`, or in any ancestor directory are followed and used 
  - F5 | blocking | Code defect (privacy leak and crash): `_clean_data("proc.start"/"proc.exit")` and `_validate_state()["procs"]` validate only `label`, leaving `tool`, `pid`, and `start` unvalidated and allowing missing `pid` 
  - F6 | blocking | Code defect (privacy leak): `ClaudeRegister.poll()` and `_clean_data("session.*")` validate `name` and `status` with `_hook_check(..., "name")`, which does not reject `USER_NAMES` 
  - F7 | blocking | Code defect (privacy leak): worktree `branch` validation in `probe._wt_record` and `collector._worktree_data` (`skill/scripts/collector.py:191-195`) omits `_address_free` and `USER_NAMES` checks 
  - F8 | minor | Defense-in-depth gap: `_clean_data("host.sample")` does not sanitize `procs[].label` or `procs[].state` at the collector boundary 
  - F9 | minor | Test gap (surviving mutant M8): `test_f3_relative_or_unsafe_home_is_refused_by_both_append_paths` `chmod(0o755)`s `self.home` before testing `os.path.relpath(self.home)` 
  - F10 | minor | Test gap (surviving mutant M4): no test supplies a single disallowed argument to an absolute shebang (e.g., `#!/bin/sh a=b\n` or `#!/bin/sh a;b\n`) 
  - F11 | minor | Test gap (surviving mutants M6a, M6b): no test covers 1-argument `#!<bin>/env env\n` (with multicall `env`) or `#!<bin>/env alias\n` (symlink to `env`) 
  - F12 | minor | Test gap (surviving mutant M7): `args="node-name"` is tested without creating an executable `node-name` in `self.bin` 
  - F13 | minor | Test gap (surviving mutant M15): boolean-in-identity test uses `[True, 0, 0]`, which never equals `[st_dev, st_ino, st_size]` regardless of type 
  - F14 | minor | Test gap (surviving mutant M23): no test exercises > 64 distinct accounts in `accounts-*.last` 
  - F15 | minor | Test gap (surviving mutant M24): no test checks `_inbox_identity` refusing an unsafe (`0o755`/foreign) `inbox` when a matching `.last` cache exists 
- **Review 182 test gaps:**
  - F10 | minor | Test gap (surviving mutant M15): test_f16 pads " fixture-user " with spaces, so removing `or name.strip() in USER_NAMES` at probe.py:641 survives all 1008 tests 
  - F11 | minor | Test gaps (surviving mutants M9, M10; missing symlinked-home test): post-append re-lock contention, newer-timestamp invalidation, and symlinked home are untested 
  - F12 | minor | Test gaps (surviving mutants M2, M4): _command_target directory loop-exit return and non-"env" symlink alias to env are untested 

## Terminal audit fixes, FT1 to FT1c (`terminal/gateway/**`, `terminal/web/**`; full bar)

- **Reviews 178, 181 and 184.**
  - 178 failed FT1.
  - 181 failed FT1b.
  - 184 failed FT1c on F1: write completion fakes liveness.
- **The owner merged FT after review 184 (2026-12-08).** The owner's words: "Merge now, then FT2". FT1c is strictly better than the live hub, which has no heartbeat at all.
- **FT2 has a settled direction:**
  - Liveness progress counts only frames read from the peer, which is end-to-end proof. A completed write only proves that the local kernel buffer, or the `tailscale serve` proxy, took the bytes.
  - While output is flowing to a peer, its ping gets up to 30 s for the pong, so a slow phone mid-burst is not cut off. If it is cut off, it reconnects to the same tmux session.
  - liveness.Idle loads `last` before `time.Since`, and Mark keeps the maximum with a compare-and-swap (184 F3).
- **Also for FT2:**
  - the web-5 session-id half: the gateway gives each shell an id in list, create and ticket;
  - a distinct gateway `not_paired` code, so the web forgets the pairing only on that code;
  - no test covers the agent result-write mark or `Stream.Resize`'s mark;
  - the 2 s and 4 s test intervals assume the kernel's write bursts are shorter than that.
- **Review 184 findings:**
  - F1 | blocking | Outbound Conn.Write completion into the local kernel TCP buffer fakes liveness progress and keeps dead peers open far past PingInterval + PingTimeout 
  - F2 | minor | On default Linux loopback socket buffers (as production labterm runs behind tailscale serve), a healthy slow steady reader at 64 KB/s during a burst is still closed at production 15s/10s intervals, and review 181's short intervals still close healthy readers 
  - F3 | minor | Progress.Idle() can return a negative duration under concurrent Mark(), stretching Quiet's timer reset past every 
  - F4 | minor | Test gap (surviving mutant M7): TestProgressPutsThePingOff does not enforce that Quiet looks again one interval after the last progress 
  - F5 | minor | Test gap (surviving mutant M12c): the !errors.Is(err, net.ErrClosed) guard suppressing false ping-timeout logs on clean hub close is not exercised by any test 
  - F6 | minor | Test gaps (surviving mutants M12d, M10c): removing progress.Mark() on agent handler result writes and on Stream.Resize survives full package tests 
  - F7 | nit | Test gap (surviving mutant M15): openLocked() sizing via f.Stat() is untested; sustained open failures in orphaned state grow audit.log.1 until open recovers 
- **Review 181 test gaps:**
  - F3 | minor | Test gap (surviving mutant M8): dropping the !a.unnamed guard in auditFile.Write survives the test suite 
  - F4 | minor | Test gap (surviving mutant M4): dropping late && from `if err == nil 
  - F5 | minor | Test gap (surviving mutant M18): replacing gate.Source(r) with a hardcoded source in agentStream's RecordAgentFrom survives the test suite 
  - F6 | minor | Test gap (surviving mutant M19): passing "" instead of f.Machine to RecordAgentFrom in agentStream survives the test suite 
  - F7 | minor | Test gap (surviving mutant M10): omitting os.Remove(next) when rename(audit.log, audit.log.1) fails survives the test suite 
  - F8 | minor | Test gap: F1 regression tests use synthetic mock ping functions rather than real coder/websocket connections with blocked concurrent Writes 
- **Review 178 test gaps and nits:**
  - F5 | minor | Surviving mutant M25 (test gap): /api/signin/passkey audit rate limiting is untested 
  - F6 | minor | Surviving mutant M23 (test gap): audit_suppressed clearing of session/device/agent tags is untested 
  - F7 | minor | Surviving mutant M24 (test gap): expired FinishEnroll audit event is untested 
  - F8 | minor | Surviving mutant M27 (test gap): slow request body deadline on GET requests is untested 
  - F10 | nit | ESC/CSI bypass skips latest() for hardware Escape/arrow keys and bracketed paste, but cannot fabricate keystrokes 

## Machines telemetry and Network page, MV1 to MV1c (`skill/scripts/{probe,collector}.py`; full bar)

- **Reviews 188 and 193.** 188 failed MV1/MV1b on five code defects (macOS page-size ABI and Mach port leak, gateway ping target, raising readers, unbounded numbers, negative readings); MV1c fixed them and 193 passed.
- **193-F1:** `net_bytes()` returns (0, 0) on truncated `/proc/net/dev` or `netstat` output with no interface rows, so the second tick reports 0 B/s instead of a gap (pre-existing fallback).
- **193-F2:** `_vlinux_memory()` subtracts before applying the byte ceiling, so two out-of-range values can give `used = 0` from rejected inputs.
- **193-F3:** one out-of-range fan reading nulls the whole `fans_rpm` list instead of only that fan.
- **193-F4:** the six RFC 1918 supernet network and broadcast endpoints can still reach the ping argv.
- **193-F5, F6:** surviving mutants: `_vint`'s 64-character cap (the test uses a 5000-digit token that CPython rejects anyway); no 172.16.0.0/12 gateway or boundary test.
- **193-F7 to F9 (nits):** `_vnum` accepts bool and keeps -0.0; negative hex route flags and `\s*` across newlines; enum checks without a type check; macOS swap used above total.

## Hub vitals and tailnet feed, HV1 to HV1d (`skill/scripts/{hub_store,hub_pull,live,ops_routes,tailnet}.py`; full bar)

- **Reviews 186, 192, 195 and 196.** 186 failed HV1 on five code defects (health text and version leaks, quadratic parsers, ping target zone IDs, serve state failing open); 192 failed HV1b on serve state staying true after a status failure; 195 failed HV1c on unserialized ticks across overlapping workers; HV1d fixed it.
- **196-F1:** a stopped worker still runs netcheck, serve and ping in the tick it is inside (stop is checked at entry and before writing, not between commands), holding the tick lock for up to about 18 s before discarding the results.
- **196-F2 to F5:** surviving mutants: the post-stop reset block in `Feed.tick()`'s finally; `gpu.util_pct` rejecting a bool; the machine id filter in `Feed.__init__`; the zero floor on `key_expiry_days` for an expired key.
- **192-F2 to F12 and 195-F2 to F8** were fixed in HV1c and HV1d.

## Pages, PG1 to PG1d (`skill/assets/ops/**`; page-only bar)

- **Reviews 187 and 191.** 187 failed PG1 on two code defects (transmit particles leaving the canvas; a huge `last_seen` throwing); PG1b matched workshop D after the lead's visual check, PG1c fixed 187, PG1d scaled the fabric wells; 191 passed.
- **191-F1:** `sum()` can overflow to Infinity on extreme disk rates and flatten the Disk I/O ribbon (cannot occur on real counters).
- **191-F2 to F4:** surviving mutants: the 60 s stale-tailnet threshold; the window scroll redraw listener; a measured `key_expiry_days` of 0 rendering "0 days".

## btop deep link, BT1 to BT1d (`terminal/web/{app,model}.mjs`; full bar)

- **Reviews 185, 189, 190 and 194.** Three reviews failed the link lifecycle; after the third the owner chose the narrower design (take the link in the same step the page first becomes ready). 194 passed BT1d.
- **194-F1:** the hostile-hash test does not assert `parseLink(hash) === null` or zero machine-list calls, so a `/m` flag on `LINK_MACHINE` survives (linkMachine still rejects).
- **194-F2, F3:** no test drives `openLink` with a stale epoch while the mode is ready, or drops the mode clause from `live()` (equivalent today: every way out of ready bumps the epoch).
- **194-F4 (nit):** pagehide while `api.me()` or `api.createShell()` is in flight is verified only in the reviewer's adversarial tests; `signin(mode)` deny-lists 'killed' rather than allow-listing the three sign-in screens.
- Equivalent survivors noted by the builder: the ready clause in `live()`; clearing `ready` after `run`.

## Machines page fixes after the owner's phone check, PG2 to PG3b (`skill/assets/ops/**`; page-only bar)

- **Lead review (Claude), PASS on 18740e5.** PG2 stopped re-renders from clearing canvases (patchHTML keeps a canvas's width and height) and removed the btop button (owner); PG3 made Network the third Machines view chosen by the URL fragment; PG3b redrew the router.
- **PG2-F1:** the Machines view click guard has no test (a surviving mutant; unreachable today).
- **PG2-F2:** canvases are matched by position, so a future state-dependent node before a canvas would replace it and blank it for up to 200 ms (today only the "No machines configured" transition).
- **PG2-F3 to F5 (nits):** an unknown fragment shows Overview but stays in the address bar (/view/pipeline rewrites it); a canvas whose markup once set a size keeps it after dropping it (none does); the machines-view header comment lists only two views.
- **Open:** the terminal's `#open=…&run=btop` handling and the iOS app's btop routing are now unused; remove both in a later pass.

## Network fabric removed and cards paired, PG4 and PG4c (`skill/assets/ops/**`; page-only bar)

- **Lead reviews (Claude).** The first review FAILED PG4 (b454307) on a code defect: data re-renders reset the scene's rings, glow and arcs for up to 200 ms (the same class as PG2). PG4c fixed the class: elements list painter-owned attributes in `data-anim`, and `patchHTML` leaves those alone on reused nodes; a guard test requires every attribute `animateScene` sets to be listed. The second review PASSED 10494b9. In a browser, 12 s of live updates blinked in 24 of 548 samples on b454307 and none on 10494b9.
- **PG4-F1 (nit):** removing `animated.delete('data-anim')` in `patch-html.js` survives; no test declares the token `data-anim` itself.
- **PG4-F2 (nit):** reading the old and fresh `data-anim` lists as one combined list survives; it only protects a newly declared attribute one render early.
- **PG4-F3 (nit):** splitting `data-anim` on a single space instead of `/\s+/` survives; only tabs or newlines would differ.
- **PG4-F4 (minor, not a regression):** the scene's LAN lines and arcs are unkeyed `<path>` nodes matched by position. When a node's LAN or path state changes, an arc can reuse a LAN node and lack its dash offset until the next frame (dashes may jump for up to 200 ms, no blink). Hardening: key scene paths by node id.
- **PG4-F5 (nit):** at 600 to 1000 px the visual order (Latency before Peers) differs from the DOM and screen-reader order.
- **PG4-F6 (nit):** the rings sit in an SVG with `overflow:visible` and spread past the scene on phones, under the next panels; the old full-window canvas reached as far.

## Star Systems removed and Codex weekly only, PG5 (`skill/assets/ops/**`; page-only bar)

- **Lead review (Claude), PASS on 3353483.** Pipeline keeps Board, Circuit and Run Log (`#systems` opens Board); the Codex card shows only the 10080-minute window (owner: no 5-hour window on the Codex plan).
- **PG5-F1 (minor, test gap):** when both windows are 10080 minutes the primary wins; swapping the order survives every test. No known reading has that shape.
- **PG5-F2 (minor, wording):** when the card falls back to an older weekly reading it still says "from the last Codex turn on X"; machine and age are right, but "last weekly Codex reading" would be exact. The header chip shows no age (as before).
- **PG5-F3 (minor, test gap, pre-existing):** the Codex meter's `active: true` can be flipped without a failing test.

## Telemetry view removed, health warnings on Overview, PG6 (`skill/assets/ops/**`; page-only bar)

- **Lead review (Claude), PASS on cca6a65.** Machines is Overview | Network (`#telemetry` opens Overview); Overview cards warn on disk >= 90%, CPU >= 85 °C, memory pressure and vitals older than 30 s; the router reading stays fresh for 30 s. Owner decision: keep a slower vitals feed (10 s, collector change after FC2).
- **PG6-F1 (minor):** `Math.round` vs `Math.floor` for the disk percentage is untested (99.6% could read 99%).
- **PG6-F2 (minor):** no test asserts the warning line does not animate.
- **PG6-F3 (nit):** the hub does not enforce disk used <= total, so a corrupt reading prints an absurd percentage; capping it is optional.
- **PG6-F4 (nit):** any pressure value other than "normal" warns; the hub only accepts normal, warn or critical, so this cannot happen today.
- **PG6-F5 (nit):** staleness compares the hub's timestamp to the browser clock (as before); a device clock off by more than 30 s shows "Vitals stale" falsely or late.
- **Behaviour note:** a machine that stops sending shows "Vitals stale" 30 to about 45 s after its last reading (the page re-checks on each 15 s `/live.json` poll).

## Collector structural fix, FC2 to FC2d (`skill/scripts/{collector,accounts_feed,statusline_observer}.py`; full bar)

- **Reviews 197, 199 and 200** (agy, security). 197 failed FC2 (envelope unfiltered; blanked worktree fields made the hub reject the event). 199 failed FC2b+FC2c (a refused inbox line wedged the inbox; truncation before filtering; size checked before filtering). 200 failed FC2d on three narrow defects (below).
- **The owner merged FC2 to FC2d after review 200 (2026-12-09).** The owner's words: "option 1 merge FC2 to FCd now and fix these three in FCe". FC2 to FC2d: account commands run only as verified native binaries (a script goes to its native interpreter as an argument; the kernel never parses a shebang; env never runs); one filter order for every event (syntax checks, filter full text, truncate, filter again, every hub rule, write or refuse); a refused inbox line is skipped and counted; user names compared after NFKC and casefold; emails filtered; the observer home must be its own real path.
- **FC2e (next pass) must fix review 200's blocking findings:**
  - F1: `_privacy_comparison` normalises (NFKC) before removing zero-width characters, so an NFD user name with a zero-width character between base and combining mark passes; remove zero-width characters first, then normalise.
  - F2: the second `_privacy_data` pass raises `KeyError` on `git.worktrees` when a user name equals "repo" or "name" (a key dropped in pass 1); the second pass must never crash, and refusal stays the only failure mode.
  - F3: FC2d made `ClaudeHooks._drain` rewind only on `OSError`, so `RuntimeError("spool damaged")` skips unwritten inbox lines; rewind on every failure to write the spool, skip only privacy or validity refusals.
- **Review 200 minor findings:** F4 the "hidden" branch placeholder is not itself checked against user names; F5 Turkish dotted capital I and other invisible format characters outside the five-codepoint list; F6 surviving mutant M23 (version filtered before slicing); F7 surviving mutants M13 and M14 (two-letter TLD boundary, leading-dot offset in `_has_email`); F8 non-string dictionary keys, `inbox_refused` unvalidated in state, `_command_target` edge.
- **Review 199 and 197 minor findings not closed by FC2b to FC2d:** cross-script lookalikes (out of scope by design); review 197 F8 nits (`_privacy_data` tuple branch, empty user name, parent tool inheritance, makedirs intermediate modes under umask 0).

## Phone card stacks into the machine columns, PG7 (`skill/assets/ops/**`; page-only bar)

- **Lead review (Claude), PASS on 5368474.** Phone presence cards take the next first-seen place in the machine columns instead of an extra column that wrapped to a new row (owner report, Duo unfolded portrait).
- **PG7-F1 (by design):** a lab machine first seen after a phone is placed after it, so in one column a new lab card can sit below the phone until the page reloads.
- **PG7-F2 (nit):** the PH2 geometry test now compares the phone's column with itself; the guard against old `.presence-column` CSS covers the real risk.
## Collector review 200 fixes and the 10 s vitals feed, FC2e (`skill/scripts/collector.py`; full bar)

- **Review 202 (agy), PASS on a008a35.** Closes review 200 F1-F3 (format characters stripped before NFKC, the second filter pass never crashes, every spool write failure rewinds the inbox) and F4, F5, F8; vitals default 10 s (owner decision: drop the Telemetry view, keep a slower feed).
- **FC2e-F1 (test gap):** the two-letter TLD boundary in `_has_email` (review 200 M13) is untested; the builder's fixture rule allowed only `example.invalid`. Use a non-delegated two-letter TLD such as `example.xx`.
- **FC2e-F2 (test gap):** surviving mutants M03, M04, M29 on the Unicode normalisation controls in `_privacy_comparison` and `_private_string_safe`.
- **FC2e-F3 (pre-existing):** a direct `Spool.emit(kind, non_dict)` raises `AttributeError` instead of `EventRefused` on 22 of 25 kinds (internal callers always pass dicts).
- **FC2e-F4 (scope):** invisible Default_Ignorable characters outside category Cf (for example U+034F) and Cc controls are not stripped before comparison; deliberate obfuscation only.
- **FC2e-F5 (test gap):** surviving mutants M26, M10, M22.
- **FC2e-F6 (nits):** a dual write-and-save failure window at the pre-emit checkpoint; `host.sample` integers over 20 digits; a Pass-2 comment.

## Terminal liveness, flow control and shell identity, FT2 to FT2d (`terminal/gateway/**`, `terminal/web/**`; full bar)

- **Reviews 198, 201, 203 and 204** (agy, Linux). 198 failed FT2 (Linux buffers queued output ahead of the ping). 201 failed FT2b (allowance timing race, unbounded agent stream writes, name parsing, tmux restart). 203 PASSED FT2c. 204 found FT2d's production change correct and failed one test helper that waited on the old tmux server's pid (an unreaped zombie in the reviewer's sandbox); fixed in 2cfca58 to ask tmux itself, then all five real-tmux tests ran 30/30 on tmux 3.6 (Bravo) and 3.8 (Charlie). Merged under "use first, harden later" (2026-12-09).
- **What FT2 to FT2d do:** liveness only from what the peer sent; acks every 64 KiB and at most 256 KiB in flight to the phone and from each agent; the pong allowance follows unacked output; write deadlines on agent streams; shell ids (never reattach a saved tab to a different shell); tickets bound to the tmux server pid, session and id and checked before attaching; agent streams end with their control link; `not_paired` only for unknown devices; a tmux command that reached the exiting server is retried (up to 3, 100 ms apart); a local tmux failure answers 503 `unavailable`.
- **Review 203 minor findings:** F1 `CreateShell`'s check of `new-session -P -F` output and its orphan cleanup untested (M08, M09); F2 the agent-side stream write deadline untested (M42); F3 `Stream.write`'s default timeout fallback untested (M45); F4 constructor cleanup of pre-FT2 saved tabs untested on a locked load (M40); F5 the stale-socket guard in `ack()` untested (M37); F6 the sign-in retry banner under-asserted (M39); F7 (nit) the hub acks agent streams only every 64 KiB, with no idle flush; F8 (nit) `Wrote()` in wsterm is unused after FT2c.
- **Review 204 minor findings:** closed in 2cfca58 (exact-match and single-run tests, the caller's error on cancellation, the shellError comment).
- **Design limits:** a phone draining slower than about 8.7 KB/s while the 256 KiB window is full can miss the pong deadline and reconnect; the page's "unavailable" wording says the machine is offline, which is a little off for the hub's own machine.
- **Pre-existing on Linux:** `internal/term` `TestLeadRunCloseParallelSameGroupLeaderDiesOnHUP` fails on the Bravo on main as well (untouched by FT2).

## Live graph, LG1 to LG1d and LG2 to LG2c (reviews 205 to 209)

Merged under "use first, harden later"; all code defects were fixed before merge. Remaining test gaps and nits:

- Review 208 N15 (`leavingAt = active ? Infinity`, near-equivalent) and N16, review 209 O4 and O7: the zero-clamps on fade opacity in `graph-live.js` are not pinned by a test; they matter only when a render gap is longer than the fade. Reproduction: review 209 `mutate209.py O4 O7`.
- Review 209 F2: the graph's status rule keeps an empty `act` and does not map an unknown `act` to idle as `liveStatus` does; the hub sample path does not validate `act`. Reproduction: an exact group with act `zzz` gives idle in `liveStatus` and the recorded status on the graph.
- Review 209 F3: the holo machine chip reads "1 agents"; the LG1 test asserts that wording.
- Review 209 F4 (note): a record whose process is gone but has a recent event twinkles while labelled "not running" (codex: "idle"), matching `liveStatus`.
- LG1b look: halo brightness varies about 4 to 10 per cent on large nodes and about 60 per cent on small ones (lead canvas measurement); tune after the owner's inspection if large nodes read as too steady.

## Hand-off traces, LG3 and LG3b (reviews 210 and 211)

Review 210's four defects were fixed in LG3b and review 211 passed it. Remaining:

- Review 210 F5b: `lab_handoff.py` walks parents with separate `ps -p` calls and does not check parent start times, leaving a narrow pid-recycling window between hops (cycles are caught).
- Review 211 F1: `collector._clean_data` with a non-dict `data` and a `codex-hook`/`agy-hook` adapter raises `AttributeError` instead of `ValueError` (still fails closed, unreachable from the inbox adapters). Reproduction: `collector._clean_data("handoff", None, adapter="codex-hook")`.
- Review 211 F2: mutant N5c (hook-adapter guard placement relative to `host.vitals`, `accounts.reading`, `host.sample`) survives; no test emits those kinds with a hook adapter.
- Review 211 F3: mutants B2 and B3 (fade reversal and wake-up recalculation when a hand-off reaches a leaving node) survive.
- Review 211 F4: mutants B4, B6 and B8 (ring trace animation timer, Links toggle with an active hand-off, reduced-motion trace expiry) survive.
- Review 211 F5: mutants B15, B16 and B22 (15-second trace lag cap, unreachable `p.at < e.observedAt`, `hooks.pid` fallback) survive.
- Review 211 F6: `isdecimal` accepts non-ASCII digits (use `isascii() and isdecimal()`); `traceTime` falls back to now for synthetic events without times.

## Orbital holo graph, LG4 (review 212)

Review 212 PASSED cd85920. Remaining:

- F1: the "no rings" guard only catches `ellipse` draws; a ring drawn with line segments (mutant M8a) would pass. No ring is drawn today.
- F2: nothing at the mounted view catches the orbit clock resetting on a layout or data refresh (mutants M25, M28); review 212's reproduction R212-1 kills M28 and should be adopted.
- F3 (owner-visible): the overview and Reset view now fit the whole swept orbit volume, so nodes look about 20 to 30 per cent smaller than before; the old fill assertions were replaced. An LH3b fixture changed because two agents of one machine can land under 34 px apart at 382 px.
- F4 (owner-visible): stale clouds now orbit with the rest (their activity distance frozen), and a stale-only scene keeps the frame loop running; Auto rotate used to stop when every cloud was stale.
- F5: no test that Orbit's state cannot change under reduced motion (mutant M6c); not reachable by users.
- F6: the zoom `+` test now allows plus or minus 1 on the shown radius (rounding).
- F7: the "Lab core" label is not reserved, so agent labels can overlap it; review-status gold is close to the core gold; the gold remap target may already be another machine's colour.
- F8: faster inner moons can pass through others in the same band (spacing is computed for static slots).

## Planets, LG5 (review 213)

Review 213 PASSED 67d33f9. The builder's sandbox refused Node child processes, so it ran test files directly; the lead and the reviewer ran `node --test` outside the sandbox (2,322 pass). Remaining:

- F1: the painter's own comet and hand-off fallbacks to the planet are untested (mutants M19, M20, M21 move them to the Lab core and survive); the scene endpoints are tested and correct.
- F2: the 0.4 alpha on a stale planet's glow is untested (mutant M13).
- F3: the LH2e settle bound went from 8 to 9 frames (measured 8 at base, 9 at head).
- F4: planet names are reserved only against agent labels; two planet names, or a planet name and "Lab core", can overlap, and a near moon can cover a planet name.
- F5: the focused-camera test's last two position checks are now redundant.

## Live context and P2 wording, LC1 to LC1c (reviews 214 to 216)

Reviews 214 and 215 failed LC1 and LC1b on code defects (unbounded context window; unlabelled Claude rows on /ops; machine name where an id was expected); all were fixed in LC1b and LC1c, and review 216 PASSED 2391e59. Remaining:

- Review 216 F1: page mutant R13 survives: an unmapped host's Accounts row could lose its "unknown machine" label without a test failing (no raw id leaks).
- Review 216 F2: a machine with no colour gets a palette colour on /ops but no colour in the Accounts panel.
- Review 215 F7: the observer's `or _address is None` guard is equivalent through `main()` (mutant N17); a truncated `lab_address` module edge case is untested.
- Review 214 F8b: `state.sessions` and the Accounts session lists rely on the session lifetime rule for bounds; no explicit cap.

## Accounts as a Machines tab, MA1 (`skill/assets/ops/{chrome.css,js/machines-view.js,js/main.js,js/header.js}`; page bar; review PASS, lead Claude reviewer)

1. Nit, `main.js` chip on Machines: sets `location.hash = '#accounts'`, which pushes a history entry, while the view buttons use `replaceState`. Repro: on `/view/machines#overview` tap the chip, then Back: returns to Overview.
2. Note, `chrome.css`: `/view/graph` is a scroll view, so it also gets the 4.5rem + safe-area bottom room (per the brief's "every scrolling focused page"). Include it in visual checks.
3. Test gap, `machines-view.js`: swapping the order of `views` against `mounts` makes `node --test tests/js/` hang rather than fail (killed by timeout). Repro: `views = ['overview','accounts','network']`.

## Terminal page timers, FT2e (`terminal/web/socket.mjs`; review 217 PASS)

FT2e fixed the blank terminal: the page called the browser's `setTimeout`/`clearTimeout` with the `Connection` as `this`, which browsers reject, so every output frame threw. The owner confirmed a live prompt on the phone after deploy. Remaining:

- F1, test gap: `terminal-ft2e-web.test.mjs` exercises the browser-strict `cancel` only through `stop()` cancelling the ack timer. It does not cover `stop()` cancelling a pending retry timer, `onclose` cancelling a pending ack timer, or the 64 KiB immediate-ack `cancelAck()`, all under browser timers. Each mutant (skip those calls in `socket.mjs`) survives that file alone and is killed by `terminal-socket.test.mjs` and `terminal-ft2b-web.test.mjs`.
- F2, nit: the test's comment credits the receiver check to WebIDL `[LegacyUnforgeable]`; `setTimeout`/`clearTimeout` come from the `WindowOrWorkerGlobalScope` mixin on the `[Global]` Window. The modelled check itself is right.

## Claude account cards, AC1 and AC1b (`skill/assets/ops/js/{store,accounts-model,accounts-panel,feed}.js`; page-only; AC1 review FAIL on D1, AC1b re-review PASS, lead Claude reviewer)

The AC1 review failed on D1: a reading with a null `read_at` sorted as older, so a sign-out never replaced an old reading on an open page. AC1b fixed it: the store compares `attempt_at` first, then `read_at`, with null as older. The owner checked the cards on the phone before the merge. Remaining:

- A3, test gap, `store.js`: when two readings have equal `attempt_at` and equal `read_at`, nothing tests which one is kept (mutant `>=` to `>` survives). Repro: a snapshot reading at attempt T, read T-5, 40%, then an SSE reading with the same times at 70%: the code keeps 40%, the mutant shows 70%. Not user-visible; the collector re-sends identical readings.
- A10, test gap, `accounts-model.js`: no test covers a failed command reading whose `attempt_at` equals the statusline reading's (mutant `>` to `>=` survives).
- A12, test gap, `accounts-model.js`: the newer-failure check uses `failedReading(command)`; replacing it with "any error" (`!!command.error`) survives, so no test covers a newer command reading with an error that is not a failure (for example `identity_unverified` with meters).
- AC1 review notes M5, M10, M11: surviving mutants judged equivalent; no change needed.

## Codex usage per machine, CX1 (`skill/assets/ops/js/{store,accounts-model}.js`; page-only; review PASS, lead Claude reviewer)

CX1 keeps each machine's newest Codex reading (hub snapshot, live and replayed `token.usage`), so a builder's reading no longer vanishes 30 minutes after its last turn. 29 of 31 mutants killed. Remaining:

1. Test gap, `store.js` `keepCodexReading`: no test sends two readings with the same `read_at` from different sources (mutant `>=` to `>` survives). Not user-visible: two readings stamped the same second differ by at most one turn.
2. Test gap, `accounts-model.js` `codexCards`: the guard against an entry with neither window is unreachable through the store (mutant survives); only a hand-built state differs.
3. Nit, `store.js`: timestamps are checked finite and positive but not capped at 1e11 like the hub's `account_number`; a millisecond `resets_at` would show a far-future reset. The hub already filters these.
4. Nit, wording: the reset note shows as the meter label with "—" plus "reset · no Codex turn since", not one combined line; reads well in the visual check.

## External source audit, 2026-12-10 (verified by three lead Claude reviewers at ca71cc8)

An external read-only audit was checked claim by claim. Low findings recorded here; D1 (attention waits drop out of the 400-id window within minutes because vitals use ids) and the swallowed device-save error are scheduled as fixes; 7b, 7c, D2, D3, the chat feed and Phase A trust are by design or owner decisions.

1. Terminal, `shells.go` End / `web/app.mjs` picker: End acts by shell name only (`{machine, name}` through api.go and the agent path), and names are reused (lowest free `lab-term-<n>`). A picker left open while its shell ends and a new one takes the name would end the new shell. Carry the shell id and refuse a mismatch, as tickets already do.
2. Terminal, `web/socket.mjs` / `web/terminal.mjs`: output is acked on receipt, before xterm parses it; the 256 KiB window bounds the network, not xterm's queue. Vendored xterm discards writes past 50,000,000 pending bytes ("write data discarded"). Reachable with long fast output in a background tab (throttled timers). Tie acks to the write callback or pause when the parser queue is large; show a visible notice on discard.
3. Hub, `snapshot.py` `clean_procs` (and `sane`): known fields are checked, unknown fields kept (documented as legacy). Bounded by hub depth, string and size caps, and the collector's privacy filter runs first. Close the nested schema at ingestion.
4. Fallback probe, `snapshot.py` probe path: still used for stale or unselected machines; its label check is an exact username match (`probe.py` `_label`), while the collector filter matches normalized words case-insensitively (a compound label such as "<user> lane" differs). Apply the same rule.
5. Fallback probe, `snapshot.py` `subprocess.run(... capture_output=True)`: no byte cap on stdout (time-bounded only); the hub pull caps replies. Add a cap.
6. Network page, `tailnet.py` / `network.js`: a failed or unrecognised Serve reading leaves `funnel_off` false, and the page says "Funnel is on" and "Not tailnet only" (warning style). Fails safe, but claims a measurement; show "unknown" instead.

## Token Meter collector and hub, CX2 (`skill/scripts/{account_reader,collector,accounts_feed,hub_pull,live}.py`; agy review 218 FAIL on test gaps only, no code defect; merged under "use first, harden later")

Review 218 confirmed the three-message app-server exchange (no credit-consuming call in any path), the refresh path's bounds (no command, path or unbounded work reachable from HTTP or SSH), and the end-to-end Codex reading. 35 of 45 mutants killed. Surviving mutants of named controls (fix first in the next collector pass; F1 before any other Codex change):

1. F1 (blocking test gap): `collector.run()` passes `codex_limits_enabled` from config, but no test pins the false/default path (mutants `=True` or `=accounts_enabled` survive). Off by default is what keeps Codex reads off the Echo.
2. F2 (blocking test gap): the 1 MiB read cap in `account_reader.CommandRunner`: neither the `min(65536, OUTPUT_CAP - total)` clamp nor the post-read cap check is pinned (tests write one aligned 1048577-byte chunk).
3. F3 (blocking test gap): the refresh marker in `collector.read_command`: `O_NOFOLLOW` (no symlink test) and the 0600 creation mode before `fchmod` are not pinned.
4. F4 (blocking test gap): `af._command_execution` (trusted interpreter, no kernel shebang) is bypassable without a test failing; assert the resolved executable and a refused shebang returns (127, b"").
5. F5 (minor): the JSON-RPC error-reply branch never asserts the transcript equals the three messages.
6. F6 (minor): the pre-spawn `closed` check and the `Path(home).is_dir()` guard on `read … refresh` are untested.

## Stage-flow Board, PV1 and PV1b (`skill/assets/ops/js/board.js`; page-only; PV1 review FAIL on the NodeList defect, PV1b re-review PASS, lead Claude reviewers)

PV1 replaced the mission board and Circuit with the stage-flow Board. The PV1 review found that three focus-restoring lines called `.find` on `querySelectorAll` NodeLists, which throws in browsers; PV1b spreads them and adds an opt-in NodeList fake. Remaining:

1. Nit: `tests/js/board-dom.mjs` returns NodeList-like results only when asked (`dom({ nodeLists: true })`); make it the default for Board mount tests so a new `.find` on a NodeList fails everywhere.
2. Nit: `flowEffects` repeats the trace lifetime check that `buildBoard` already applies (mutant M8 survives); harmless.
3. Nit: the Board canvas's `data-anim` is untested (mutant M27); only the list and card are patched.
4. Note: `skill/assets/ops/index.html` still lists `circuit` in `data-modules` (import map only, never fetched); SP2 removes it.
5. Note: approval-role agents (stage `you`) appear only in cards and the keyboard list, never on a node, consistent with removing the needs-you rail.

## Hub activity rollups, SP1 and SP1b (`skill/scripts/{hub_store,live}.py`; agy review 220 FAIL on invented busy zeros, re-review 222 PASS)

SP1 added per-minute busy agents and agent-action events to the hub rollups and serves them at `/rollups`. Review 220 found samples without a process list counted as 0 busy; SP1b averages only valid lists (null when none) and makes the parameters strict. Remaining (review 222, all minor):

1. F1: non-ASCII digits after the first `since` digit are not exercised (mutant `[0-9]` to `\d` survives).
2. F2: `max_num_fields=3` is not pinned directly (defence in depth; the field set check already refuses extras).
3. F3: an extra `limit` parameter is tested only with the key enabled.
4. F4: `k=` (even blank) is accepted when key protection is disabled.
5. F5: the lock in `Store.activity_rollups` is untested.
6. F6 (nit): `group.get("act")` assumes every `procs` element is a dict (rows come from the cleaned ingest path).

## Codex command trust, CX2b and CX2c (`skill/scripts/accounts_feed.py`; agy review 219 FAIL on three trust defects, re-review 221 FAIL on test gaps only, merged under use-first)

CX2b lets the Codex check run from a group-writable folder whose group is owner-only (this user, plus root and, on macOS only, `_mbsetupuser`). Review 219 found empty groups trusted, duplicate group records bypassing the member check, and no check that the caller's own identity resolved; CX2c fixed all three. Review 221 found no code defect (55/55 break-it cases refused) and left these surviving mutants:

1. F1 (blocking test gap): in `command_environment()`, a failed `pwd.getpwuid()` defaulting `owner_only` to `{0}`, `{os.getgid()}` or `{uid}` survives; the lookup-error test only uses gid 34567.
2. F2 (blocking test gap): the same in `_command_execution()` (direct `#!` and `#!/usr/bin/env`).
3. F3 (blocking test gap): `_group_trust()` returning `{0}` on failed self-verification survives; the test never offers gid 0.
4. F4 (blocking test gap): stripping whitespace on the user's own name survives; add a padded user entry (`"laneuser "`).
5. F5 (blocking test gap): `root` uid check `== 0` to `<= 0` survives; add negative root uids.
6. F6 (minor): eight disallowed-member cases omit this user from `members`, so they stop at the membership check; also test `/` in the cross-group target check.
7. F7 (minor): `sys.platform == "darwin"` is not pinned against `startswith("darwin")`.

## Token Meter button, CX2p (`skill/assets/ops/js/{store,accounts-model,accounts-panel,header}.js`, `chrome.css`; page-only; lead Claude review PASS on 30cac79)

The Token Meter button (left of every header) and the Accounts Refresh share one refresh request and stay pending ("Reading…" / "Requested") until a newer reading arrives or 20 seconds pass; the first snapshot asks once. Remaining:

1. F1 (minor): after a reload that follows a failed Codex check, the snapshot's newest command row is the failure, so the older good reading replayed from `/history` is refused and the card says "No Codex reading yet" (live it says "· last check failed"). Keep the newest good command reading apart from the newest attempt.
2. F2 (minor, mutants): M1 `>` to `>=` in `observe`; M2 requestAt ignoring the newest reading seen; M16 a snapshot not raising `accountReadingAt`; M18 `keepCodexReading` dropping the carried command; M23 "last check failed" without checking the error field; M24 the command reset text; M27 `.token-meter` `min-height:44px` not pinned.
3. F3 (minor): `header.js` now imports `accounts-panel.js` statically; the `main.js` and `accounts-slot.js` comments still call it optional.
4. F4 (minor, performance): the Token Meter controller recomputes `model.cards` on every dispatch and ignores it.
5. F5/F6 (nit, visual): `.hdr-strip` is now 44 px everywhere (overriding the 28 px short-screen rule), and on fixed-height strips the 44 px button overflows the 39.8 px content box and is clipped 2 px at the top (`overflow:hidden`).

## Activity Spectrum, SP2 and SP2b (`skill/assets/ops/js/{spectrum,store,feed,pipeline,views}.js`, `pipeline.css`; page-only; SP2 lead Claude review FAIL on recent minutes drawn as gaps, SP2b re-review PASS)

SP2 added the Spectrum view (ridge height = Run Log events per minute, crest points = busy agents). Its review found that the minutes since the hub's last 600 s rollup were drawn as gaps; SP2b fills them from the page's own per-minute counts and busy means (only minutes watched in full; a rollup wins; wires on one machine sum). Remaining:

1. Minor: after a wire goes quiet (its collector stopped), the page fills its closed minutes with 0 events, so a stale machine's dimmed ridge sits on the quiet floor instead of showing gaps. Fill a minute only when the wire had a `host.sample` or activity event in it (the hub's own bucket rule).
2. Nit: `spectrum.js` ignores a row's own host id that the snapshot maps to null (unbriefed; mutant N9 survives; looks unreachable).
3. Nit: equivalent survivors N2 (fill loop to `<= current`, overwritten by the live edge) and N16 (no cutoff filter on `busySamples` in `applyEvent`; pruned on every reduce).
4. Minor (SP2 review): `busy` points under reduced motion and gap swell were tightened in SP2b; still open from SP2: browser clock vs hub `ts_ingest` skew can hide the newest strip events; nothing visual marks a gap (it reads as the quiet floor).
5. Visual: the legend now has an opaque backing so the stale stamp stays readable; it hides the terrain behind it at 390 px.

## Token Meter polish, CX2q (page-only; lead Claude review PASS on 95911de)

CX2q fixed the 2 px clip of the Token Meter button (the strip's content box is now 44 px everywhere, overriding the 28 px short-screen rule) and kept the last good Codex reading after a failed check and a reload. Remaining (all minor):

1. S7: setting `source: 'command'` unconditionally in the store survives; when a session reading is the newest good one and a newer failed command arrives, the card would read "as of … · last check failed" instead of "from the last Codex turn on …" (older gap, same code at base).
2. A2: `attempt_at > read_at` to `>=` in `accounts-model.js` (same-second failure only).
3. S5, S6: equivalent survivors (read_at tie, early return).

## Account fingerprints, CX3 and CX3b (`skill/scripts/{account_reader,accounts_feed}.py`, `skill/assets/ops/js/{store,accounts-model}.js`; agy review 223 FAIL on two defects, re-review 224 PASS)

CX3 groups Codex and Claude cards by a one-way 16-hex fingerprint of the account id (Codex 0.175 and later) or the signed-in address (Claude); the raw id or address is never kept. Review 223 found a status-line-only machine claiming identity and lone-surrogate ids crashing the fingerprint; CX3b fixed both. Remaining (review 224, minor):

1. F1/J31: deleting `if (!r) return [];` in the Codex grouping survives; a machine holding only a failed command attempt (before `/history` arrives) would then throw and blank the panel. Add that state to the tests.
2. F2/J13b: the Codex identity tie-break `r.attempt_at === before.attempt_at &&` is not pinned (real collectors set read_at equal to attempt_at).
3. F3 (nit): `parse_claude_account` masks the unstripped address but fingerprints the stripped, lower-cased one (an address with spaces shows "hidden" with a fingerprint); `account_fingerprint` does not type-check `provider`; J29, which machine's account label wins when two identified machines share a fingerprint, is not pinned.

## Device save errors, DS1 (`terminal/gateway/internal/{device,audit,admin,api}`, `cmd/labterm`, `terminal/web/app.mjs`; agy review 225 FAIL on test gaps only, no code defect; merged under use-first)

Revoke, Kill, Reset and ClearKill keep their in-memory effect and report `device.ErrNotSaved` when `devices.json` cannot be written (API 500 `not_saved`, admin `error not_saved`, status `unsaved=1`, audit reason `not_saved`, read-time retry at most every 10 s, page message). The registry structure tests now admit exactly one `state.retry` call in `with` (review 225 checked 17 bypass shapes, all refused). Remaining:

1. F1 (blocking test gap): `registryError`'s `errors.Is(err, device.ErrNotSaved)` is not tested with a wrapped error or a same-text non-sentinel error (`==` and text-compare mutants survive).
2. F2 (blocking test gap): moving `recordKillNotSaved` inside `ClearKill`'s locked borrow survives (ruling 7 says after unlock; a blocking audit writer test would catch it).
3. F3 (blocking test gap): the not_saved audit tests decode only kind and reason; dropping the session and device tags or logging on RootRoute instead of KillRoute survives.
4. F4 (minor): a backwards clock step on the retry interval is untested (production uses the monotonic clock).
5. F5 (minor): the nil-`Audit` guard in `recordKillNotSaved` is untested.
6. F6 (minor): the page's `epoch === this.epoch` guard before the not-saved message is untested.
7. F7 (nit): no `retry(r, r)` negative fixture in `seam_lock_test.go`; the structure test comment still says "three-statement".

## Live Spectrum, SP3, SP3b and SP3c (`skill/assets/ops/js/{spectrum,store}.js`, `pipeline.css`; page-only; review 228 found test gaps and the clock skew fixed in SP3c, re-review 230 PASS)

1. Minor (review 230): a late burst can stall the live window. The hub clock offset is the plain median of the last 32 live arrivals, so if 17 or more of them arrive late in one burst, the median follows the delay. In the probe, 32 events spread over 120 s and received at once gave an offset of −61.9 s, and a fresh event then lands off the right edge until 17 fresh events arrive. This needs the page frozen while visible with the stream open. A fix changes the brief's plain median, for example by dropping outliers.
2. Note (review 230): in live mode `buildBoard` gets hub-corrected time (`spectrum.js`). Agent ages are arguably more correct for it; pulse flashes, the one thing it misaligns, do not show on the Spectrum.

## Attention inbox, AI1 and AI1b (`skill/scripts/hub_store.py`, `skill/assets/ops/js/{store,header,inbox}.js`, `chrome.css`; agy review 226 FAIL on four defects, re-review 229 found test gaps only, ready under use-first)

1. F1 (blocking test gap, review 229): four mutants on the snapshot closer queries survive the Python tests. Each is a real scope or ordering bug if introduced; the JS side kills the equivalents (JM26, JM37).
   - M36: `if not actor:` becomes `if True:`, so a sibling subagent's lifecycle would close another subagent's wait.
   - M40: `tool.end` is added to the parent lifecycle query and index, so a child's `tool.end` would close the parent's wait.
   - M49: the parent query orders `id ASC`.
   - M50: the older child closer overwrites a newer parent closer.
   Reproduce: apply any one to a copy of `hub_store.py` and run `test_hub_attention.py` and `test_hub_store.py`.
2. F2 (minor, review 229): hub and page differ on provenance for closers. The hub's closer queries accept an `inferred` closer, while `store.js` accepts only `observed` closers. A wait the live page keeps open can therefore be closed after a snapshot reload. Add `AND provenance = 'observed'` (or the page rule) on both sides, with a test.
3. F3 (minor, review 229): equal-timestamp closers (`closer_ts === wait.ts` with a higher id) are untested; JM21 and JM40, `>=` becoming `>` in `store.js`, survive.
4. F4 (nit): the `events_wait_closers` partial index is unused.
5. F5 (nit): minor DOM and focus edge cases in `inbox.js`.

## Deployment view, DV1, DV1b and DV1c (`skill/scripts/{deploy_code,collector,hub_store}.py`, `skill/assets/ops/js/deploy-view.js`; agy review 227 FAIL on two defects, re-review 232 PASS on 27a15be)

1. F1 (test gap, review 232): the `folder_fd` open flags `O_DIRECTORY` and `O_CLOEXEC` in `deploy_code.py` are untested (M04 and M05 survive). Add a FIFO-as-folder case and inspect the folder open call.
2. F2 (test gap): `os.read(fd, min(65536, remaining + 1))` losing its `+ 1` survives (M59). The growth test mocks `os.read` without honouring the size; grow a real file after `fstat` instead.
3. F3 (test gap): dropping `not isinstance(name, str)` survives (M45); a non-string name would raise `AttributeError` instead of giving "unknown".
4. F4 (nit): the two-step epoch-reset test drives `Store.ingest` directly, not through `hub_pull.Puller`.


## Test flake: account command lifecycle on macOS under load (`tests/test_account_info.py`, pre-existing on main)

`CommandLifecycleTests.test_group_timeout_cap_and_shutdown_kill_helpers_and_exclude_them` sets `PATH` to an empty temp folder, then on macOS calls `ps` by name when the helper has not stopped at the first check. Alone it passes; under load (the Python and JS suites in parallel) both subtests error with `FileNotFoundError: 'ps'`. Call `/bin/ps` by absolute path, or wait without `ps`.

## Terminal owner pass, Phase B: PB-go, PB-web and PBb (`terminal/gateway/`, `terminal/web/`; agy review 231 FAIL on two defects, fixed in PBb; re-review 233 PASS on 4bef9fb)

1. F6 (minor, review 231): the honest hub has no size cap on the `owners` frame. With 16 passkey endorsements and long credential IDs the frame passes 64 KiB, and every agent then disconnects in a loop (the probe measured 91,582 bytes). Cap it on the hub, for example by limiting credential ID size or the endorsements sent.
2. F8 (minor): `labterm-agent repin` on an open connection does not stop `authorize` until an `owners` frame arrives or the agent reconnects.
3. F9 (minor): `ownersFrame` decides whether to save by comparing 32-bit fingerprints. Compare the canonical key sets exactly.
4. F11 (nit): a stale step-up during Approve costs three Touch ID prompts, and closing the Devices panel during Approve reopens it (`gen === this.panelGen` is missing in `app.mjs`).
5. F12 (accepted limit): both the pass and an endorsement are signed by the same `assert` ceremony over an opaque hash. A malicious hub-served page could therefore get an unlock tap to sign an endorsement. This is beyond the brief's "while unlocked with the page open" limit and worth a ceremony split in the native app.
6. Missing: an audit event for endorsements (needs `internal/audit`, outside the lane).
7. Agent nonce cache is in memory: after an agent restart, a captured tab can be replayed once within 120 s.
8. PBb note: `devices.json` does not yet refuse `null` inside nested passkey fields (signCount, backupEligible, backedUp) or inside an endorsement. A null credential ID or public key is already refused by the key checks, but a null signCount still loads as 0.
9. PBb note: the hub upgrades and then closes with 4403, so a refused tab briefly reads "Connected". A tab opened with an `onConnected` callback (BT1, a new shell plus a command) runs that callback once before the close arrives; its input never reaches the agent.
10. F1 (test gap, review 233): no test omits `killed` or `usedIds` on its own from a v2 `devices.json`; M13 and M14 (`absent` weakened to `isNull`) survive.
11. F2 (test gap): removing `"passkeys"` from `deviceFields` (M20) survives, because every test device with passkeys is also endorsed. No test omits `revoked`, `created`, `issuerId`, `passkeys` or `deviceKeys` on its own (M24).
12. F3 (test gap): in `wsterm.Bridge.Refuse`, dropping the request accounting (M04b) survives. The test checks only an upper bound, not that Shutdown waits for an in-flight refusal.
13. F4 (test gap): `Refuse` with compression enabled (M05) survives; no test offers `permessage-deflate`.
14. F5 (test gap): a case-insensitive Origin match (M37) survives; there is no case-mismatch or wrong-port Origin test.
15. F6 (minor, pre-existing): `devices.json` version 1 accepts `"devices": null` and missing `killed` and `usedIds`. Item 8 covers the nested passkey nulls.
16. Design follow-up (owner, 2026-12-10): rethink the hub-served page and single-unlock ceremony; see item 5 and the owner's decision.

## Usage-check leak and live Spectrum stream, SP4a–SP4d2 (`skill/scripts/{accounts_feed,collector}.py`, `skill/assets/ops/js/{spectrum,store,board}.js`, `pipeline.css`; SP4a: Claude CLI review 235 PASS on 9e0afc0 (agy review 234 never ran, quota); SP4b: lead Claude review FAIL on B1, fixed in SP4c; page SP4b–SP4d2: Claude CLI review 236 PASS on 26d2456)

1. T1 (test gap, review 235): "a missing key is never remembered" is pinned only for a pid with no memory yet. If a pid already stored with key K later reads None while its group is still active, M3 (`if current is not None` becomes `if True`) survives.
2. T2 (test gap): a mutant that refreshes the expiry on every read while the group is active survives (M11). The test reads only once.
3. T3 (test gap, minor): a remembered pid returns before the older direct-child check. For a pid that is both remembered and a direct child, a start key of None now means "not ignored" (M15 survives).
4. T4 (test gap, nit): never replacing a stored key survives (M17); it only matters for a pid reused within one active group.
5. Review 236 m1: the two event-dedupe controls (store and model) cannot be reached through any path the tests use.
6. Review 236 m2: the twinkle test never samples near the dimmest point, so a 0.3 floor passes where 0.55 is required.
7. Review 236 m3: no test covers the `e[0] <= now` bound in the live model.
8. Review 236 nits: an all-off machine card shows an empty list above `Show N off`. The live mesh is now 7 × 361 vertices per channel per frame. The 60-minute drift rate is unpinned (from before SP4).
9. SP4b review minor items: focus-restore lines after the toggle (M26 and M33) are uncovered; the arrival cutoff is off by one (M11, unused row).
10. N1 (minor, review 235, pre-existing): `_kill_group` skips `killpg` once the leader has been reaped normally, so a grandchild still alive can outlive the group's removal from `active`. If nothing queried it while the group was active, it is never remembered. Kill the group regardless, or remember all members at reap time.
11. N2 (minor, by design): a real Claude session that starts and exits between two register polls emits nothing. A register file that is never removed is re-checked on every poll, which on macOS spawns `ps` each time. Cache dead-at-first-sight files by name and mtime.

## Nothing in the top-right corner, TR1 (`skill/assets/ops/js/header.js`, `chrome.css`; page only; Claude CLI review 238 found test gaps only on 6e74c65)

1. B1 (test gap): the Pipeline header's clear zone (`chrome.css` near line 254) has no test that fails if it is removed.
2. m2: older SA1 safe-area guarantees for Pipeline and Run Log are relaxed at 560px and above. Re-pin them with the new layout.
3. m3: a folded phone held sideways (about 562×382) gets the 240px clear zone too. That matches the rule, but confirm it on the device.
4. m4: the tests check CSS source, not rendered pixels. The dock offset assumes a one-line strip, so a wrapped strip could sit lower than the dock calculation expects.
5. Follow-up (TR1 builder): the general inspector (`.insp`) is right-anchored at 900px and wider (top 5.4rem, right 1rem), so its close control can sit in the top-right area. Move it per the standing rule.

## Board hand-off chain, BC1 (`skill/scripts/{lab_handoff,collector,hub_store}.py`, `skill/assets/ops/js/{store,board}.js`; Claude CLI review 241 PASS on 6f1b1d0)

1. BC1-R1 (minor): a lane is never reopened after its merge. A new `build-<lane>` after `merge-<lane>` joins the finished chain and expires with it. Start a new chain when a hand-off arrives after the merge.
2. BC1-R2 (minor): a lead-recorded hand-off from a recording host that maps to no machine still draws a link. Check the recording host too.
3. BC1-R3 (test gap): the presence-host filter on snapshot `handoffs` is untested (P16 survives).
4. BC1-R4 (minor): an incomplete chain whose links are all older than 24 hours disappears on a fresh page load, because `/snapshot` serves 24 hours. An open page keeps it.
5. BC1-R5 (nit): a link whose two ends are the same stage point draws a zero-length curve with a stray arrowhead.

## Shared account-check registry, SP4e/SP4e2 (`skill/scripts/{accounts_feed,collector}.py`; Claude CLI review 242 on 3729ad2 found test gaps and minor items only, no code defect)

1. 242-F1 (test gap): the 0700 re-chmod of an existing home, `run` or `account-checks` folder is untested; only new folders are covered (M23, M27 survive). Pre-create the folder as 0755 and assert 0700 after a check.
2. 242-F2 (test gap): the `S_ISREG` refusal of non-regular entries survives (M7). Directory and FIFO tests pass by side effect. Add a FIFO kept open by a writer that supplies a valid key.
3. 242-F3 (test gap): `O_EXCL` on registration is untested (M17). Register over an existing entry that is not replaced and assert it is left alone.
4. 242-F4 (test gap): the absolute-path and `..` checks on the collector home are untested (M25).
5. 242-F5 (minor): `contains()` does not check that the registry folder and entries belong to the current user with no group or other access; it relies on the 0700 creation. Add an `fstat` owner and mode check.
6. 242-F6 (minor): a symlinked ancestor of the home (for example a symlinked `/home`) makes the registry silently unavailable, so server checks leak as sessions again with no log.
7. 242-F7 (minor): the stale sweep runs `start_key` for every entry without a limit (one `ps` each on macOS), and a briefly unreadable live leader's entry is deleted.
8. 242-F8 (minor): the test guard covers only the module copies passed to `guard_registry`; other loaders rely on the HOME patch alone.
9. 242-F9 (nit): M5, M6, M18, M28, M29 and M34 survive but are equivalent or speed-only.
10. 242-F10 (nit): the Codex path in `account_reader`'s runner does not register; only the collector runs Codex checks today and ignores its own groups.

## Keyboard list after a tap, KF1/KF1b (`skill/assets/ops/js/{board,spectrum}.js`, `pipeline.css`; page only; lead review and visual check)

1. KF1-m1: the panel rule depends on `:focus-visible` heuristics. A programmatic focus after a keyboard interaction can still open it, which is intended for keyboard users. Re-check on the iPhone Duo with a hardware keyboard attached.

## Board chains inferred from git, BC2/BC2b (`skill/scripts/{probe,collector,hub_store}.py`, `skill/assets/ops/js/{store,board}.js`; Claude CLI review 243 FAIL on fae3561, fixed in BC2b; review 244 PASS on 8ca83ac)

1. 244-TG1 (test gap, M14): no test proves that unchanged re-sends refresh a reported lane's `seen`. Without the refresh, a lane still being reported is dropped after 24 h and its build can replay. Add the hourly-re-send test from review 244.
2. 244-TG2 (test gap, M8/M10): the 64-lane cap in `_expire_inferred_chains`, and its least-recently-seen direction, are only tested indirectly. Seed 70 legacy lanes, send one heartbeat, and assert the newest 64 remain.
3. 244-N1 (minor): when a merged chain is dropped 24 h after its merge, an agent session still open in the old lane clone infers a fresh `build-<lane>`. Keep a small tombstone of merged lane heads, or require a changed head for a new chain after an expiry.
4. 244-N2 (minor): the R8 ambiguity set is keyed by lane name, so two branches that reduce to one lane name (`mn/lane-1`, `zz/lane-1`) at one head each emit build and review. Key by branch.
5. 244-N3 (nit): a detached clone worked in at `main`'s commit gets a review inferred for a just-built lane whose head still equals `main`.
6. 244-N4 (nit): `_expire_inferred_chains` runs on every ingest and rewrites `meta` each time. Run it only when something changes, or on a timer.
7. 243-F5 (minor): a builder clone left on its branch after a merge starts a new chain when it goes from idle to worked.
8. 243-P7 (nit): the Board's own `data.inferred === true` check is redundant with `store.js`.

## Island band on unfolded screens, TR1c (`skill/assets/ops/{chrome,dock,holo,network,pipeline}.css`; page only; Claude CLI review 246 PASS on 7c0637a)

1. 246-F1 (minor, user-visible on /ops): the dock header's 240 px clear zone also applies to the collapsed and expanded dock at the bottom of the screen, so at 669 px the strip wraps to two lines and takes about 40 px. Limit it to the maximised dock and the full-screen graph. Fix in TR1d.
2. 246-F2 (minor): the maximised header's min-height adds the safe area a second time (the max dock already pads by it), wasting about 24 px of the Holo scene. Fix in TR1d.
3. 246-F3 (test gap): the inspector's 560 px lower bound is pinned by a single width (M3 fails only the 560×669 test).
4. 247-1 (test gap): the TR1d bottom-header test checks the ordinary end padding only at 669 px; other widths only assert the island padding is absent.
5. 247-2 (nit): the safe-area test ignores the header's own 10 px top padding, so "safe + 120" is a lower bound, not the exact edge.

## Board chains for any project, BC3 (`skill/scripts/{probe,collector,hub_store}.py`, `skill/assets/ops/js/{store,board}.js`)

Two independent reviews (2026-12-11); every confirmed code defect was fixed except those here, which the lead left as rare.

1. BC3-1 (minor): git's memory is not capped. A repository built to exhaust it could take several GB for 5 seconds. An agent must already be working in it.
2. BC3-2 (minor): two stacked lanes first seen in one report both count the shared tip as theirs, so the upper one can show a merge it did not earn; it corrects itself at its next commit.
3. BC3-3 (minor): a change that always takes over 5 seconds to diff makes its repository answer only once an hour while it is among the last 64 trunk commits.
4. BC3-4 (test gap): mutants of the home rules survive in `_infer_handoffs`: the reset of the silent timer, the clone-rank test, the reviewer test beside it, `borrowed` remembered after the other lane is gone, and lanes of other projects in `theirs`.
5. BC3-5 (minor): a builder that commits in its own clone, with a `--no-ff` merge and the home worktree removed, can show one extra build line.
6. BC3-6 (minor): a branch used again on its home machine in a lesser kind of worktree gets no chain.

## Following the work between machines, BC4 (`skill/scripts/{probe,collector,hub_store}.py`)

Limits the owner accepted with the design (2026-12-11):

1. BC4-1: only records still on a machine count. A deleted branch or a removed remote takes its records with it, and git drops records after 90 days.
2. BC4-2: bare repositories, records switched off and the `reftable` format give no records; the Board then draws what BC3 draws.
3. BC4-3: a trial merge into a local trunk that is never sent can be taken as the origin when no machine sent the work.
4. BC4-4: a cherry-pick, or a patch with the same change, counts as made where it was applied.
5. BC4-5: a restored copy of a repository carries its old records; times are clamped to 90 days but a recent copy could mislead.
6. BC4-6: a stacked job is recognised only when the hub saw it cut from the other job's tip (`borrowed`); otherwise its line starts where the trunk under both was made.
7. BC4-7 (test gap): the reporter's check that a reflog file is not in the `reftable` format is redundant with finding no record files, so its mutant survives.
8. BC4-8 (review, kept): the 20-second limit is checked before each git command, which may itself take 5 seconds, so a question can run about 25 seconds.
9. BC4-9 (review, kept): jobs saved before BC4 measure the 7-day age of their starting point from the day BC4 went live.

## Terminal defects closed, TH1 and TH2 (2026-12-11; `terminal/gateway`, `terminal/web`; briefs `th1-terminal-defects.md`, `th2-linux-close.md`)

Closed, each test-first with its mutants killed, after plan reviews, a full review and a security review:
1. TH1-1, the `agentproto` frame decoder's `d.More()` (line 190 above): trailing data after a frame or a request body is refused.
2. TH1-2 (PB F8): `repin` takes effect at once; `owner.json` is rechecked on every owner proof.
3. TH1-3 (PB F9): owner-key sets are compared exactly, never by fingerprint.
4. TH1-4 (PB F6): the owners frame never exceeds the agent's limit; removals still flow (keys-only frame); growth past the limit is refused with 409 `limit`.
5. TH1-5 (PB-6): approving a device writes `device_endorsed` to the audit log.
6. TH1-6 (PB-8, PB-15): the devices file refuses nulls and gaps the writer never writes; a PB-era endorsement without a label is dropped and counted, not fatal.
7. TH1-7 (external audit item 1): ending a shell carries its id; a stale id answers 404 and the page says "Shell changed".
8. TH1-8 (external audit item 2): the page acks output at most 4 MiB ahead of what xterm has drawn.
9. TH2 (the FT2 Linux-only failure of `TestLeadRunCloseParallelSameGroupLeaderDiesOnHUP`): a product defect. On Linux a zombie-only `/proc` scan could latch "own group gone" before Close's own KILL, so a HUP- and TERM-ignoring member that forks could outlive a nil Close. It now counts as absence only after the own SIGKILL. Proven on the Bravo: the subreaper regression test fails 3 of 3 on the unfixed code and passes 3 of 3 on the fix; the strict test passed three runs with no failures.
10. LOA-N2 (Lab Ops app, separate repository, branch `loa-n2`): a failed key delete is reported as `failed`, not `reset`.

Left open, minor:
1. TH2-1 (test gap): the one line in the app's `sign()` that passes the delete result on cannot run in the simulator (it needs a real Secure Enclave key); covered by review only.
2. TH2-2 (flake watch): `TestCloseDrainSlowWriter/0/sh` failed once in one full `internal/term` run on the Alpha and passed on every rerun; TH2 cannot reach it on darwin.
3. TH2-3 (timing): `TestTH2ZombieOnlyAfterOwnKillLatchesAndStopsSignalling` requires the latching probe within 3 ms of the own KILL; it could flake only under very heavy load.
4. TH2-4 (accepted limit): a member the gateway user may not signal (setuid), or one that joins the session's group while zombies hold it, can still outlive Close after the own KILL, as since dc6ffc2.
5. TH1-9 (test gap): the hub's API body decode is also refused at the gate (`gate.go`), so the dispatch check is defence in depth; its test calls `dispatch` directly.

## Consolidated hardening pass, HZ (2026-12-12; lanes A to J and X, plus the Lab Ops app lane I)

The full-bar pass this file promised. Every open item was rechecked against the code first; 175 real items went to eleven lanes and a cross-lane round. Each lane was built test-first, then got an Opus full review (and a security and data-loss review where the risk called for it), with fix rounds until it passed. Closed: about 150 items, most of them test gaps (named mutants now killed) and the rest small defects. Notable fixes: the collector refuses non-object event data; the account-check registry checks owner and mode, caps its sweep and logs an unusable registry once; probe and snapshot commands are byte-capped and always killed at the deadline; the hand-off recorder reads process start times in a fixed C locale; the chat feed skips malformed lines instead of emptying; the hub refuses disk used above total, keeps only known process fields, accepts only observed closers, and keeps open chains for a week; the terminal page no longer reopens a closed Devices panel and the unused btop link is gone; the gateway's asset walk is fully pinned; labterm checks its machine name; the app clears a stale biometric record and shows a failed reset.

Left open, each needs a decision:
1. SP4-N1: a usage-check grandchild still running after its leader exits normally is neither killed nor remembered.
2. PB-7: agent tab nonces live in memory, so after an agent restart a captured tab can be replayed once within the 120 s window.
3. PB-9: a refused terminal tab briefly reads Connected before the hub's 4403 close (needs a ready frame or a grace period).
4. PB-F11, second half: an Approve with a stale step-up can ask for Touch ID up to three times.
5. EXT-6: the Network page says Funnel is on when the Serve reading failed (the wire pins failure as false/false).
6. LOA-N3, second half: resetting the app's key does not revoke the old public key on the gateway.
7. Page: LG5-F4 planet-name overlaps; SP2-4 gap marker and clock on the activity strip; SP3-1 the hub clock estimator; PG5-F2 the Codex weekly fallback wording; LG4-F7 gold colour closeness; LG3-211-F6 the traceTime fallback; PG6-F3 the page-side 100 percent cap.
8. FC2-minor (197/199): intermediate folders made by makedirs follow the umask; a `{"tool": null}` key precedence; cross-script lookalikes (out of scope by design).

Left open, minor (review notes):
1. The registry-guard source scan judges a module, not each class; two hub test classes load the feed unguarded but never touch the registry.
2. Other `run_both` callers keep the 2 s timeout and can flake under very heavy load; the pid-file poll in one probe test can race under load.
3. PW4-N1's test does not assert `p.tool`; a canvas inside an unkeyed wrapper is still matched by position; the safe-area cascade model ignores `!important`.
4. Without `--machine`, labterm now names the hub by its cleaned first host label; the live hub passes `--machine` explicitly.
5. A dead-register lookup that fails once delays that session's start by up to 60 s.
6. Real-phone checks: Secure Enclave key creation during a Touch ID lockout, and a real fingerprint change.
7. TH2-2 flake watch stays; H5-171 two second-order mutants survive (hook moved and stat swapped together).

## Owner decisions on the HZ items, FX (2026-12-13; lanes P, Q, R, T and the Lab Ops app lane S)

The owner decided the eight items above. Each was rechecked against the code first; each fix was built test-first, got an Opus full review (plus a security and data-loss review for P and Q) and fix rounds until it passed.

Fixed:
1. PB-7: the terminal agent refuses any tab or shell-end statement signed before the agent started, so a statement accepted by the previous process cannot be replayed after a restart. The start is kept wall-clock only and is lowered when the clock steps back below it, so a time-sync correction does not refuse tabs until true time catches up (the first version compared Go monotonic readings and never lowered; the second review caught it). Agent only; no disk state, protocol or page change.
2. PB-F11, second half: Approve reads the step-up freshness from `/api/me` first and unlocks before endorsing when it is stale, so a stale step-up costs two Touch ID prompts and one sheet instead of three and two. The `stepup_required` retry stays as the fallback; a failed `/api/me` keeps the old order.
3. EXT-6: `funnel_off` and `serve_tailnet_only` are three-state. A failed or timed-out Serve command, or a shape the strict allow-list does not recognise, gives null, and the Network page shows "Unknown (could not read Serve)" with the warning style kept. A recognised real AllowFunnel true wins wherever it appears, so the page still says Funnel is on; nothing unrecognised can read as off.
4. LOA-N3, second half (by hand, with a note): the app's reset footer and the page's key-reset message now say to revoke the old row in Devices after pairing again. The gateway is not changed: the old private key lived only in the phone's Secure Enclave and is gone.
5. PG5-F2: the Codex card says "from the last Codex reading on <machine>" and the reset note "reset · no reading since".

Left by decision (no code change):
1. SP4-N1: a usage-check grandchild that keeps stdout open is already killed at the deadline; only one that detaches stdout and stays in the group escapes. Revisit only if a phantom session is seen after a usage check.
2. PB-9: the refused-tab "Connected" flicker. The callback that acted on it was removed in HZ; if it is ever fixed, say Connected on the first output frame (page only), not with a hub ready frame.
3. Page items LG5-F4 (a moon can briefly cover a planet name; drawing names after the discs is the cheap fix if wanted), SP2-4, SP3-1, the LG4-F7 colours and PG6-F3. LG3-211-F6 is closed on both surfaces; the LG4-F7 label half is closed.
4. FC2-minor: the empty user name is guarded, the tuple branch is internal only, the null tool has no visible effect after event cleaning, intermediate folders matter only for a custom nested home under umask 0, and lookalikes stay out of scope by design.

Left open, minor (review notes):
1. A tab refused because it predates an agent restart shows the page's "not approved yet" wording; reopening works.
2. With the start lowered, a clock stepped back below true time lets the hub replay a statement the previous process accepted in that gap, the same exposure as a restart on a clock that far behind; it needs the hub already compromised.
3. Pre-existing: the nonce cache ages entries by monotonic time while the tab window uses wall time, so a wall step back of three minutes or more can let one process accept a statement twice; it needs the hub already compromised.
4. The race test for the start lock asserts only under `-race`.
5. The key-reset message does not say to confirm the new row by its code first; revoking the new row by mistake is recoverable (it forgets the device and goes back to pairing).
6. Removing the `funnel_off === false` term from the page's warning condition is not caught by a test, because the hub always sends both fields with the same value.

## Python 3.9 test run: 33 environment failures (owner decision, 2026-12-14)

Under the Mac's `/usr/bin/python3` (3.9.6) the full suite reports 33 failures; under Homebrew `python3` (3.15) and on Linux it passes (1,983 tests). The same 33 fail on base `869902c`, so they predate the SSE cap change.

- **Which tests:** `tests/test_account_resolution.py` (22: `test_owner_only_group_trusts_directories_executable_path_and_interpreter` x20, `test_owner_only_env_interpreter_and_root_directory_are_trusted` x2) and `tests/test_fix_fc2_commands.py` (11: `test_env_name_alphabet_and_alias_to_env` x4, `test_f2_only_ascii_space_and_tab_separate_words` x3, `test_exact_127_byte_line_and_unterminated_line`, `test_f1_scripted_env_is_never_executed`, `test_fixture_execution_does_not_spawn_a_platform_identity_reader`, `test_native_binary_keeps_original_argv_and_executable`). Added by AI3 (2026-12-07) and FC2 (2026-12-09).
- **Cause (environment, not code):** these fixtures copy `sys.executable` into a temporary folder and run the copy as the account command. Apple's Python 3.9 (both the Xcode and the Command Line Tools builds, on Alpha and Echo alike) loads `@executable_path/../Python3`, so a copy elsewhere aborts in dyld before running: every case reads `(-6, b'')`, SIGABRT with no output. A copied Homebrew or Linux interpreter runs normally.
- **What it does not mean:** no defect in `accounts_feed.py`; the code under test never copies an interpreter, and the rest of the suite and the syntax guards pass on 3.9. These security tests simply cannot execute under Apple's 3.9.
- **Why 3.9 stays (owner, 2026-12-14, option 1):** support is kept while it stays cheap (decision of 2026-12-07). The servers run 3.14 and the Mac collectors run Homebrew 3.15, but a plain SSH command on a Mac still resolves `python3` to Apple's 3.9.6 (the `snapshot.py` probe path `ssh host python3 -I -`, and the forced collector-read command), so the source stays 3.9-compatible.
- **Fix in the hardening pass (test-only):** before these fixtures start, run one copied interpreter; if it cannot run from another folder, stop with a single clear message ("this Python cannot be relocated; run these tests with Homebrew python3 or on Linux") instead of 33 crashes. Never a silent skip: the run must say the security tests did not execute. No production change.
