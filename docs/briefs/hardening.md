# Brief: the consolidated terminal hardening pass (H5)

The owner's rule "use first, harden later" (AGENTS.md §9, 2026-12-08) moved review test gaps and small defects to `docs/hardening-followups.md`. This pass works through the terminal entries on that list on the **full bar**, before the terminal is opened beyond the owner's own devices. The owner approved the terminal follow-ups on 2026-12-08.

Terminal work is built by the lead's own Claude agents on this Mac (AGENTS.md §1, "Terminal builders"). The pass is split into four lanes that own separate files, so that they can run at the same time. Base: `main` at the commit that adds this brief.

**Out of scope:**
- the Lab Ops app entries (a separate repository, with the native app work);
- the account readers (pass AI3f, `docs/briefs/account-info.md`);
- the Pipeline views (review 159, page-only).

## Rules for every lane

- **Find the work.** The list is `docs/hardening-followups.md`. Read every entry your lane names, then the code and tests it points at. Some entries name a review's report that you cannot read. The entry text is your specification: if it is too thin to act on, stop and report rather than guess.
- **Defects need RED first.** Where an entry names wrong behaviour (marked **fix** below), write a test that fails on the current code for that reason, then fix it. Answer the six questions (AGENTS.md §3) in your report.
- **Test gaps.** Where an entry names a surviving mutant or a missing test, write the test, then prove it.
  - Apply the mutant to the real source, run the test and read the FAIL.
  - Then put the source back from a copy you saved under `.tmp/<lane>/`, never with git.
  - Check that `git diff` shows only your intended changes.
  - Report each mutant with the test that kills it. For concurrency mutants, give the kill count out of 10 runs, plain and under load.
- **Already fixed.** An entry that later work already fixed or covered needs no change. Show which test or line covers it, with a mutant run if it is a named control.
- **Keep to your lane.**
  - Change only your lane's files.
  - New test files go in your packages and are named `*_h5_test.go` (Go) or `terminal-*-h5.test.mjs` (JS).
  - Do not edit `docs/hardening-followups.md`: the lead updates it.
  - Do not change routes, ports, binds, Host checks or the vendored module.
- **Go** (AGENTS.md §5): from `terminal/gateway`, run `sh ../../.tmp/lead-goenv.sh "$PWD/../../.tmp/<lane>/go" <go args>`, or set up the same environment yourself under `.tmp/<lane>`.
  - While working, run only your packages' tests.
  - At the end, run once each: `go vet ./...`, `go test ./...` (the `term` package takes about 7 minutes), `go test -race` on your packages, and the linux/amd64 and darwin/arm64 builds of both commands.
- **JS:** run `node --test --test-timeout=120000 tests/js/`.
- **Python:** run the suite from AGENTS.md §5 once at the end, to show nothing else moved.
- **No git writes.** Leave your work uncommitted, write the AGENTS.md §6 report to `.tmp/<lane>/report-h5<x>.md`, and repeat it as your final message.

## Lane HD · device registry, pairing and the state file (`.worktrees/lane-hd`, branch `t5/hd`)

**Files:** `terminal/gateway/internal/device/**`.

**Entries:**
- Review 124's mutant list, now covered by T2e-f, which was never reviewed: confirm each named mutant is killed 10 of 10, plain and loaded, and bring the two open M17 invalidation subcases to 10 of 10.
- Review 127 F1–F9.
- Review 142 F5, F6, and the registry and state-file parts of F7 and F8.
- Review 144 M1–M3 (registry and state-file parts) and N1.

**Fixes:**
- 142 F5: `decodeState` applies the same credential-ID bounds, passkey and key caps, and issuer checks as the live paths.
- 142 F6 / 144 M3: `loadState` opens with O_NOFOLLOW, checks with fstat (regular file, owner, full mode), and refuses non-regular files and a symlink swapped in.
- 144 N1: correct the `Config.Saved` comment.

## Lane HA · gateway routes, admin, gate, sessions and the terminal socket (`.worktrees/lane-ha`, branch `t5/ha`)

**Files:**
- `terminal/gateway/internal/api/**`, except `agents.go`, `agents_test.go` and `agent_integration_test.go`;
- `terminal/gateway/internal/{admin,gate,session,wsterm}/**`;
- `terminal/gateway/cmd/labterm/**`.

**Entries:**
- Review 128 F7–F12, plus the lead's note that `main.go` passing the audit log has no test.
- Review 133 R133-1 to R133-6.
- Review 140 F1–F5.
- The API parts of review 142 F7–F8 and review 144 M1–M2.
- Review 145 F5.
- The "same class, older gateway code" `wsterm` entry.

**Fixes:**
- R133-1: `touch` returns a bool, and the input path refuses the write when it is false.
- R133-6: `jsonErrors` guards against a second `WriteHeader`.
- 128 F12:
  - a 204 carries no JSON content type;
  - `MintTicket` errors map to their own statuses, not all to 409;
  - admin replies match `"error "` exactly;
  - assets are read through `os.OpenRoot`, keeping every existing cap and skip rule.
- 145 F5: `labterm admin agent-remove` accepts `--` before a name that starts with "-".
- `wsterm`: `readInput` stops writing to the PTY synchronously. It uses a bounded input queue with its own writer: 1 MiB or 1024 frames, the same as the agent's A3. A full queue ends the stream, which was the lead's A3 decision.

## Lane HT · terminal agents, the hub's agent routes and shells (`.worktrees/lane-ht`, branch `t5/ht`)

**Files:**
- `terminal/gateway/internal/{agents,agent,agentproto,shells}/**`;
- `terminal/gateway/cmd/labterm-agent/**`;
- `terminal/gateway/internal/api/agents.go`, `agents_test.go`, `agent_integration_test.go` and new `internal/api/agents_*_h5_test.go`.

**Entries:**
- Review 145 F6–F7.
- Review 147 F5–F13.
- Review 148 M1–M7.
- Review 149 F2–F7.
- Review 150 M1–M5.
- Review 151 M1–M5 and N1.
- Review 152 F1–F6.
- Review 155 F1 and F3.
- Review 135 W4-1 to W4-3.

**Fixes:**
- 145 F6: a removal is applied only once `agents.json` is saved. On a save error the agent stays, and the command reports the failure.
- 147 F12: `run` refuses a missing state folder. Only `enroll` creates it.
- 147 F13: remove the doubled `defer cancel()`. Caller-supplied keys are checked as valid P-256 keys (D, X and Y).
- 148 M1: `/agent/enroll` and `/agent/enroll/finish` answer 503 after Close.
- 150 M5: `Remove` takes the link out of the map under the lock before `Close`.
- 151 N1: a stalled send and its reply together wait no longer than RequestTimeout.
- 152 F1: the heartbeat stops before `closeWithin`. A clean hub close logs no ping timeout and keeps its full close window.
- 152 F6: the writer takes no queued frame after `done` closes.
- 155 F3: decide whether test fakes should keep being accepted, and state the rule. The production parser must not accept a line it cannot place.

## Lane HW · the terminal page (`.worktrees/lane-hw`, branch `t5/hw`)

**Files:**
- `terminal/web/**`, except `terminal/web/vendor/`;
- `tests/js/terminal-*.test.mjs` and new `tests/js/terminal-*-h5.test.mjs`.

**Entries:**
- Review 129 F3–F6.
- Review 130 F3–F4.
- Review 131 M1.
- Review 134 F6.
- Review 136 F136-5.
- Review 137 F137-1 to F137-3.
- Review 139 F1–F4.
- Review 141 F1–F2.
- Review 143 F1–F4.
- Reviews 146, 153 and 156–158: everything listed, except 157 K1 (see Out of scope at the end).

**Fixes:**
- 129 F3: a network error on the first `/api/me` retries instead of enrolling with an empty code.
- 129 F4: an `endShell` that finishes after `pagehide` never overwrites the saved tabs.
- 129 F6: the symbol keys follow the order in the brief that introduced them.
- 137 F137-1: an abandoned pairing request's error never shows over a newer panel.
- 139 F4: `inApp` requires a `postMessage` function.
- 143:
  - F1: a paired device's unlock screen does not show the "sign in with a code" banner, if this is not already fixed;
  - F3: a blank stored size means the default;
  - F4: the label says "px".
- 146 F4: `parseTab` returns nothing for an invalid key instead of throwing.
- 156 R4: "+ new" gives up after 20 seconds with a message, and works again.
- 156 R7: a saved tab whose machine is offline at restore stays saved and reopens on a later restore. It is not dropped.
- 157 K2: Shift+Page Up and Shift+Page Down scroll the scrollback.
- 157 K3: hardware keys send the usual xterm sequences:

  | Key | Sends |
  |---|---|
  | Option+Backspace | ESC DEL |
  | Ctrl+Backspace | `\x08` |
  | Alt+Enter | ESC CR |
  | Alt+Esc | ESC ESC |
  | Ctrl+/ | `\x1f` |
  | Ctrl+2 | `\x00` |
  | Ctrl+3 | `\x1b` |
  | Ctrl+4 | `\x1c` |
  | Ctrl+5 | `\x1d` |
  | Ctrl+6 | `\x1e` |
  | Ctrl+7 | `\x1f` |
  | Ctrl+8 | `\x7f` |

- 158 M1: a revoke started before a lock does not refresh Devices in the new session.
- 158 M2: a "killed" error from a pending action after a lock shows the killed state.

**Out of scope in this lane:** 157 K1. The composition Enter needs a check on a real device and stays on the list.
