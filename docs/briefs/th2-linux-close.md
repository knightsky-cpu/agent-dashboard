# Brief: TH2, closing a shell on Linux can leave a process running

The hardening list held one unclear terminal item: `internal/term` `TestLeadRunCloseParallelSameGroupLeaderDiesOnHUP` "fails on Linux". With the owner's go (2026-12-11), the lead ran it on the Bravo (Linux, 32 cores) from a throwaway copy of `main` (7a1962e).
- Three runs at light load: 1 to 4 of 40 trials failed per run.
- One run under load average about 25: 128 of 1200 strict trials failed. 88 failed at `phases_leadrun_test.go:157` ("strict same-group trial left group present"), 39 at `:146` (deadline exceeded), and 1 at `:168` ("hopper survived in later scan").
- macOS passes.

A read-only diagnosis (three competing hypotheses and a judge, each claim checked against the code) found **a product defect**, with high confidence.

**Built by** the lead's Claude agents on this Mac. **Base:** `mn/th1` at `c6ca5b1`. **Branch:** `mn/th2` (`.worktrees/lane-th2`). High risk (it signals live processes), so it gets the full review plus a security and data-loss review. Every new named control is mutated and the mutant killed.

## The defect

- **The probe.** On Linux, `signalOwnGroup(sid, 0)` (own_group_linux.go) follows a successful `kill(-sid, 0)` with a `/proc` scan. `ownGroupProbeResult` (own_group.go) then turns that success into `ESRCH` whenever every group member the scan saw was a zombie.
- **The race.** The scan is not atomic: it lists the directory first, then reads each stat file. A process that forks a child and then exits is seen as a zombie, and its child, forked after the listing, is never seen. The probe then reports the group gone while a live member is running.
- **The latch.** `Close` (term.go) runs `probeOwn` on every pass after reap and EOF, from the HUP phase on, and latches `ownGone` on any `ESRCH`. Once latched, it never signals its own group again: the own-group TERM and KILL step is skipped, `finishDeadline` skips its KILL, and the group is dropped from every snapshot.
- **The result.** A member that ignores HUP and TERM is never killed. `Close` either returns `nil` early with it alive (the 88 and the 1) or reaches the deadline without killing it (the 39).
- **macOS is unaffected:** `own_group_darwin.go` uses the raw kernel result.
- **In production:** on a Linux host, a session process that ignores HUP and forks before its parent exits (a `nohup` daemon, a double fork) can outlive a `nil` Close.

## Six questions

1. **When and which change:** dc6ffc2 (T2c-m, 2026-12-07) added the zombie override and the probe on every pass from the HUP phase on. Before it (84924a5), `ownGone` could be latched only by a raw kernel probe made right after the own-group SIGKILL, which a fork cannot fool. The test function dates from 84924a5, but its strict assertions (no `DeadlineExceeded`, the group probe at `:156`) arrived in dc6ffc2 itself. A busier 32-core host exposed the race.
2. **What the code does:** see the defect above.
3. **Why it was built that way:** review 78 F10. Linux `kill(-pgid, 0)` counts unreaped orphan zombies, which kept `ownGone` false until init reaped them. The override made completion prompt. The race between seeing a zombie and missing a fork was not considered.
4. **What depends on it:**
   - `Close`: `probeOwn`, the own-group TERM and KILL step, `finishDeadline`, the final sweep.
   - Production callers in `internal/api` and `internal/agent` (every shell close on the hub and on each agent).
   - Tests: `zombie_group_test.go` (`TestOwnGroupProbeZombieEvidence`, `TestProcGroupStatsOwnedTree`), `own_group_linux_test.go`, `own_group_safety_test.go`, `phase_safety_test.go`, `close_test.go`, `confirmation_test.go`, `confirmation_guards_test.go`, `guard_safety_test.go`, `phases_leadrun_test.go`.
5. **Does the fix solve it and keep the old behaviour:** see the tests below.
6. **States the change reaches:**
   - the phases: HUP, TERM, KILL and deadline;
   - the child reaped or not, and the reader at EOF or not;
   - a kernel `ESRCH` or a zombie-only scan, each before or after the own KILL;
   - a scan error, an empty scan, a zombie-only scan, a mixed scan with the live member seen, and a mixed scan with the live member hidden;
   - init reaping late;
   - `finishDeadline`;
   - a multi-threaded member whose main thread has exited: `/proc` shows it as Z while its other threads run. Today it latches `ownGone`; after the fix it is present until the KILL, which ends every thread;
   - darwin.

## The fix (settled)

- **A zombie-only scan is evidence, not a verdict.**
  - `ownGroupProbeResult` no longer returns `ESRCH` for a zombie-only scan. It returns a new sentinel error, `errOwnGroupZombieOnly`.
  - In every other case it returns exactly what it returns today: the raw kernel result, an error, or `nil`.
  - `procGroupStats` and the scan rules are unchanged. darwin is unchanged and never returns the sentinel.
- **Close accepts zombie-only evidence only after its own KILL.**
  - `Close` records `ownKilled` the moment it sends SIGKILL to its own group: in the own-group step and in `finishDeadline`.
  - In `probeOwn`:
    - A kernel `ESRCH` latches `ownGone`, as today, at any time.
    - `errOwnGroupZombieOnly` latches `ownGone` only when `ownKilled` is set. Before that, the group is treated as **present**: `probeOwn` returns true, so the scheduled TERM and KILL go out.
  - A SIGKILL to a Linux process group reaches every member, including one forked during the kill, so no live member can remain after it. Signalling a zombie-only group is safe, because its id cannot be reused while a zombie holds it.
  - The phase schedule, the grace periods and the rule of no TERM after KILL are unchanged.
- **The trade-off, accepted:** a session that leaves an orphan zombie before KILL now completes at the KILL step (about half the close limit) instead of early.
- **The test's own check** at `phases_leadrun_test.go:156` retries for up to 200 ms. It accepts `ESRCH` or `errOwnGroupZombieOnly` (all killed, waiting on init), and fails only if a nil result persists. The 50 later scans at `:161-168` carry the strict survivor check.
- **The `-parallel 1` timeout** is not a hang: 1200 trials in a row need about 40 minutes. It needs no change. Any later serial run uses `-timeout 60m`.

## Tests (failing first)

- **RED 1, unit, all platforms:** a new case in the zombie-evidence table (or a new `TestTH2…` beside it), "mixed, live member hidden": the kernel probe succeeds and the scan sees only a zombie. It must not return `ESRCH`, and must return `errOwnGroupZombieOnly`. Today it returns `ESRCH`.
  - Update `TestOwnGroupProbeZombieEvidence` where it expects `ESRCH` for a zombie-only scan. That is the contract this pass changes on purpose. Say so in the report and change only those expectations.
- **RED 2, Close-level fake, all platforms:**
  - Setup: the child is reaped and the reader is at EOF. `enumerate` always returns one member in group PID. `ownGroupSignal(0)` returns `errOwnGroupZombieOnly` until a SIGKILL to the own group is recorded, and `ESRCH` after it. `ownGroupSignal` records every call.
  - Expect: Close sends SIGKILL to its own group, and never returns `nil` before that KILL.
  - A variant: `enumerate` returns empty for four or more calls. Close must not return `nil` before the own KILL.
  - Today, Close latches at once, never signals its own group, and returns `nil` or `DeadlineExceeded`.
  - Use the existing fakes in `phase_safety_test.go` and `own_group_safety_test.go`.
- **Prompt completion kept:** after the own KILL, a zombie-only result ends Close promptly with `nil`, as `TestLeadRunLinuxZombieOwnGroupProbe` requires today.
- **Linux regression test, build tag linux:**
  - A helper process, the test binary re-executed, sets `PR_SET_CHILD_SUBREAPER` through `syscall.RawSyscall` (no cgo) and never reaps. Run one strict same-group hopper trial under it, so every exited hopper stays a zombie and the race window is always open.
  - Today, nearly every trial fails. After the fix, every trial passes.
  - It runs on the Bravo. The lead runs it there from a throwaway copy with the owner's go.
- **Must not regress:**
  - prompt `nil` after the own KILL (the new fake test below);
  - all of `own_group_safety_test.go`, with a kernel `ESRCH` authoritative and never signalled again;
  - all of `phase_safety_test.go`, including 5c85bb1's no TERM after KILL and per-group grace;
  - `TestCloseProbeRefusalNeverAuthorizesOwnSignal`;
  - darwin behaviour;
  - the strict 10×40 run and the changing-group best-effort measurement.

## Verification

- **This Mac:** `go test ./internal/term` (about 7 minutes) and `-race` on it. Also `go vet ./...`, `go test ./...` and both builds. Because the Linux test files never compile on the Mac, also run `GOOS=linux go vet ./internal/term` and `GOOS=linux go test -c -o /dev/null ./internal/term`.
- **The Bravo, with the owner's go,** from a throwaway copy that is deleted afterwards, every run with a hard time limit:
  - the subreaper test on the unfixed code first (RED observed and recorded), then on the fix;
  - the full `go test ./internal/term`, and `-race` on it;
  - the strict test three times at the load the host has. Expect 0 failures at `:146`, `:157` and `:168`, and passing Closes still at about 0.6 to 0.8 s.

## Rollout

`internal/term` runs on the hub and on every agent, so TH2 ships with TH1: agents first, then the hub.

## Plan review rulings (two reviewers, correctness and process safety)

These settle the open details and override anything above that differs.

- **The sentinel** is a plain `errors.New` value that does not wrap `ESRCH`. A test asserts `!errors.Is(errOwnGroupZombieOnly, syscall.ESRCH)`.
- **Where `ownKilled` is set:** only immediately after `p.ownGroupSignal(syscall.SIGKILL)` in the own-group step returns nil, after the call and before the deadline check that follows it.
  - Never before the call, never on TERM, never on an error return.
  - Not in `finishDeadline`: its KILL ends Close, so the flag there could never be observed.
  - A KILL sent through `sendSignal(-PID)` does not set it. That is conservative: it delays the latch to the own step, which runs first in the same pass.
- **The SIGKILL claim, qualified:** a group SIGKILL reaches every member this user may signal, including one forked during the kill (the kernel either kills the child or never creates it).
  - Accepted best-effort limits, the same as since dc6ffc2's after-KILL path: a setuid member the user cannot signal, and a member of another group that joins PID's group while zombies hold it.
- **PID reuse:** treating zombie-only as present keeps probing across passes, so the comment at term.go's `probeOwn` is extended to the pass-to-pass window. A zombie-held group id cannot be reused, and the residual case is the same accepted full-wraparound class. No code change.
- **`finishDeadline`** may now run one extra unbudgeted `/proc` scan in its probe. That is bounded, with no new loop. Note it in the code comment.
- **RED 1** is the changed expectation on the existing "zombie" and "dead" rows of `TestOwnGroupProbeZombieEvidence`. The table's `gone bool` becomes an expected error. **`TestLeadRunLinuxZombieOwnGroupProbe`** (`own_group_linux_test.go`, Linux only) changes on purpose too: it expects `errOwnGroupZombieOnly`, and not `ESRCH`. It does not test Close.
- **RED 2, primary:** `enumerate` returns empty (the member is hidden from every session scan), the child is reaped and the reader is at EOF. `ownGroupSignal(0)` returns the sentinel until an own SIGKILL is recorded, and `ESRCH` after it.
  - Assert: an own TERM at or after `termAt`, an own KILL at or after `killAt` after the TERM grace, and `nil` only after that KILL.
  - Declare the sentinel first, with no behaviour, so the RED is behavioural and not a compile error.
  - Today the sentinel is treated as a refusal: Close sends no own signal and ends in `DeadlineExceeded`. Record that failure.
- **RED 2, variant:** the same, but `ownGroupSignal(0)` keeps returning the sentinel after the KILL.
  - Expect a prompt `nil` after the own KILL, and no own-group call of any kind after the latch. This pins the new latch branch.
  - A second variant: `ownGroupSignal(SIGKILL)` returns `EPERM` and the sentinel continues. Close must not latch and must not return `nil`.
- **The subreaper test:**
  - Gate it exactly like the helper in `own_group_linux_test.go`. Call `prctl(PR_SET_CHILD_SUBREAPER)` only inside the helper branch, never in the test binary itself.
  - The parent creates the stop path and passes it in, and the helper reports its session id. In `t.Cleanup` the parent writes the stop file and runs `cleanupSessionGroups(sid)` whatever the outcome.
  - Run one trial and log the zombie count. Size the Close limit for the slower scans that thousands of zombies cause, or assert on the scan cost.
  - After cleanup the helper reaps all its children with a `wait4(-1, WNOHANG)` loop, then exits.
  - RED is observed on the unfixed code on the Bravo before the fix lands.
