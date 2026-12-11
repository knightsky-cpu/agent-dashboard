# BC3: Board chains for any project

**Owner decision (2026-12-11).** The Board keeps its look (machine rows, four stages, curves between machines). The chain from plan to merge is drawn from git for **any** project, with no setup per project. The owner approved: matching jobs by project as well as name; counting work that stays on one machine; counting any kind of review copy; detecting merges even after a rebase; readable labels; and **read-only git commands**. The last one replaces PW2's "never runs git" rule. Merge and deploy: the lead shows the owner a preview and asks before anything goes live.

The owner also asked the lead to build this one directly (2026-12-11). Review stays independent.

**Why (what BC2 misses).** BC2 only fits one way of working:
- build needs the branch in a `clone` on a machine other than its home; one-machine work gets no chain;
- a full clone outside `worktree-roots` is reported as `main`, which makes the home ambiguous, so nothing is inferred;
- review needs a `clone` (not a linked worktree) detached at exactly the home's commit; a rebased review copy never matches;
- merge needs `main` to equal the lane head exactly, at a moment the collector reads it, after a review; rebases, merge commits, trains and quick successive merges are missed;
- lanes are keyed by branch name only, so two projects can mix.

## 1. Facts from git (`skill/scripts/probe.py`, `collector.py`)

`GitFacts` in `probe.py` runs git **on a worker thread**, never on the sampling loop. `sample_once` asks it for what is cached, and it queues what is not; a fact not known yet is `null`.

**Codes.** A commit's *code* is 10 lower-case hex characters:
- for an ordinary commit, the start of `git patch-id --stable` of its change with no context lines, so a rebased copy keeps its code;
- for a merge commit, a commit that changes nothing, or a change git cannot read, the start of its commit id.

**New fields.** `git.worktrees` keeps its present fields and gains:

| Where | Field | Meaning |
|---|---|---|
| repo | `project` | first 12 hex of the smallest first-parent root of the trunk or, in a copy without one (a builder's clone of a single branch), of what is checked out; `null` when unknown or the repository is shallow |
| repo | `main_codes` | up to 64 codes, newest first; `null` when unknown |
| worktree | `code` | the code of its head; `null` when unknown, and while the worktree is stopped in a rebase |
| worktree | `work` | where its head stands against the trunk: `new` (exactly at a trunk's head), `in` (already in the trunk), `ahead` (its own work, newest commit under 3 days old), `old` (its own work, older); `null` when unknown |
| worktree | `active` | an agent, or a process an agent started, has had its working folder in it for at least 30 seconds (with no gap over a minute), within the last 10 minutes |

- *Trunk refs:* those that exist among `main`, `master`, `trunk` and `develop`, local (`refs/heads/`) and then `refs/remotes/origin/`, read from git's files as today. `main_codes` walks each one's **first parents**, newest first. Each commit adds its own code; a merge commit also adds the code of each other parent (the tip it merged). The lists are interleaved and cut to 64 unique codes.
- `main_codes` totals at most 400 per report; later repos get `null`. If a report would pass 60,000 bytes, `main_codes` of the last repos become `null` until it fits; if it still does not, the report goes without the new fields.
- *Remembered repos:* a repo found through an agent stays in the report for 24 hours after the agent leaves, so its merge is still seen. Paths stay in memory only. The 40-repo and 200-worktree caps hold, and repos with an agent come first.
- A helper process (one an agent started) can mark a worktree active, but never brings a new repo into the report. It never changes a process group's `wt`.

**Running git safely.**
- Only `/usr/bin/git`, argument lists, never a shell, in the repository's common folder. Only these commands: `rev-parse --is-shallow-repository`, `rev-list`, `diff-tree --stdin -p -U0 --root --full-index --no-ext-diff --no-textconv`, `patch-id --stable`. None writes, and none takes a lock.
- The environment is built from nothing: `PATH=/usr/bin:/bin`, `LC_ALL=C`, `HOME=/nonexistent`, `GIT_DIR=<common folder>`, `GIT_INDEX_FILE=/nonexistent/index`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, `GIT_NO_REPLACE_OBJECTS=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_ALLOW_PROTOCOL=none`. Every command carries `--no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.allow=never -c core.bigFileThreshold=1m`.
- Git runs only in a common folder that PW2's checks accepted that the collector's own user owns, and that does not point elsewhere (no `commondir` in it).
- Each command has a 5-second limit, each question about a repo 60 seconds, and each result 256 KiB; patches go straight from `diff-tree` to `patch-id` and are never kept. A failure keeps what was known, and that repo is retried after 60 seconds, doubling to an hour. Memory is not capped: a repository built to exhaust it could, for 5 seconds. That is accepted, because an agent is already running code from that repository.
- Nothing but the fields above leaves the machine: no path, message, author, date, file name, remote or diff text.

**Validation.** The collector and the hub check the new fields exactly. Both also accept a report with none of the new fields (an older collector), so the five machines can be updated one at a time. A report with some but not all of them is refused.

## 2. Inference (`skill/scripts/hub_store.py`)

State moves to a new `meta` key, `inferred_chains_2`, keyed by project and branch. The old key is deleted. Reports without the new fields are ignored: an older collector draws no inferred chain.

- **Project key:** `project`; when it is `null`, the host id and the id of the repo's first worktree, so it matches only itself.
- **Lane:** as BC2 (last segment of the branch; default branches, now also `trunk`, ignored).
- **Holder:** a worktree on the lane's branch, not missing.
- **Home:** until the lane's first link, chosen again at each pass: a `linked` holder, then `main`, then `clone`, then the machine where the lane was seen first, then the one that reported longest ago. The first link fixes it, with two exceptions: a home that was only a clone gives way to a worktree that appears before a review or merge, and a merged lane whose home let it go takes a new one. A home whose machine does not report the project is waited for, for an hour at most. Once the home is fixed, a lesser kind of holder on it (a builder's clone beside the linked worktree) does not count.
- **Trunk codes:** every `main_codes` of the project, from every machine.
- **Cut from another lane:** a tip that another lane of the project has had (its last 16 are kept) is not the own work of a lane that is not under way, until it moves on. Two lanes first seen at one tip both count it as theirs.
- **Ahead:** the home's holder says `ahead`, and its code (the lane's *tip*) is not among the trunk codes, which are known. State keeps the last tip that was ahead. If the holder's code is `null`, nothing is inferred for the lane in this pass. If the home holds none any more, the last tip stands, and the lane is still checked for its merge. A builder's copy never sets the tip: its work stays uncommitted, so it reports the old base.

Steps, at most once per chain:
1. **build:** a holder is active, and the lane is ahead, or the home's holder says `new` and the lane's last ahead tip is not in the trunk. Link: home to that machine; if several, one other than the home, then the one that reported last. If the chain's build was on the home and another machine's holder becomes active before any review or merge (and the tip is not in the trunk), a second build link, home to that machine, is emitted; nothing else repeats a build.
2. **review:** after a build and while ahead, an active worktree that is detached, in the same project, whose code equals the tip, or the code of an active holder that says `ahead`, where no other built, unmerged lane of the project has that code, or had it before its home became unsure. Link: last builder to that machine.
3. **merge:** after a build, the last ahead tip is among the trunk codes, or the home's holder is at it and says `in` or `new`. No review is needed. Link: from the reviewer, or the builder when there was no review, to the home if its `main_codes` has it, else to the machine with the oldest report that has it.
4. A merged lane starts a new chain only when it is ahead again with a different tip and rule 1 holds.

Bounds: at most 200 lanes, the least recently active, then least recently seen, dropped first; a lane not in any report for 24 hours is dropped, or for 7 days once merged, so that a session left open in it cannot start it again (replaces R9's 24-hour drop; fixes 244-N1). Reports older than 24 hours are ignored. Inference runs only when a machine's inventory changes. A fault in it is logged by its type, undone, and never stops a machine's reports.

The event is BC2's R1 shape, with two more fields in `data`: `chain` (12 hex: the start of the SHA-1 of the project key, a newline and the branch) and `repo` (the home repo's folder name, already filtered by the collector).

## 3. Page (`skill/assets/ops/js/store.js`, `board.js`)

- **Event.** `handoffData` accepts an inferred hand-off with exactly `to_host`, `label`, `inferred`, or those and `chain` (`[0-9a-f]{12}`) and `repo` (`[A-Za-z0-9._ -]{1,64}`), both or neither, and keeps them.
- **Chains.** An event with `chain` belongs to the chain of that key. One without it (lead-recorded, or from before BC3) joins the open chain with its lane name when there is exactly one; if none is open and it is not a build, the one just finished; otherwise it keeps its own chain by lane name, as today. The first event with `chain` takes over an open chain without one of its lane name.
- **Build on the home.** A build link whose two ends are the same machine is not drawn, and not listed, once the chain has a build link to another machine.
- **One line per pair of points.** Links with the same two end points are drawn once. Its label is `<stage> <lane>`, or with several lanes `<stage> <lane>, <lane> +N`: the first two in chain order, then how many more. It is solid if any of them is inferred, dimmed only if all are stale.
- **Labels never overlap** one another. Each is tried at 0.5, 0.35, 0.65, 0.25 and 0.75 along its curve, above the line and then below it, and then the same with only the first lane named, and then with that name cut to ten characters; it is left off if none is free. Order: chain order. A label left off is still in the keyboard list.
- The keyboard list names the repo when two listed chains share a lane name: `Chain x1 (lab): …`.
- All else as BC1/BC2: colours, arrowheads, two minutes after merge, stale dimming, no flicker, nothing in the top-right corner.

## Limits (the owner knows)

Work with no branch gets no chain. A squash of several commits, or a rebase that had to resolve a conflict in the last commit, changes the code, so that merge is missed. A merger that tests for a while in its own detached copy looks like a reviewer when no review came first. A branch idle for three days shows again at its next commit.

## Tests

RED first, invented data only. Section 1 tests build real throwaway repositories under the test's temporary folder with `/usr/bin/git`.
