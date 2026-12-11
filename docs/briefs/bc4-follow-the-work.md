# BC4: follow the work between machines

**Status:** approved by the owner, 2026-12-11, after a builder check and two independent critics.

## Why

BC3 draws each job's chain from git for any project. For a project whose jobs are planned and merged on one machine and built on another, the Board still shows the whole job on the builder's row:

- the job's branch is first seen on the builder, so the build link starts there;
- a merge on the lead machine is drawn back onto the builder, because the builder fetches the new trunk seconds later and BC3 prefers the job's home when its trunk has the work.

The owner wants the lines to come from evidence that holds for any project, never from naming a machine.

## The signal

Every non-bare git repository keeps a dated record (reflog) of each move of each branch, with a message saying what moved it. Measured on the lab, 2026-12-11, for a project led from Alpha:

- Alpha's trunk moved almost only by `merge`, and Alpha's copy of the remote trunk by `update by push`. Bravo's and Charlie's trunks moved only by copying (`fetch`, `merge origin/main`, `pull`); their job branches by `branch: Created from` and `commit`.
- For the starting points of Bravo's newest jobs, Alpha's record says `merge` first; Alpha pushed seconds later and Bravo fetched seconds after that.
- Lab Ops merges on Alpha read `fetch -q . <branch>:main` and `merge <branch>`.
- Experiments in throwaway repositories (git 2.54) fixed the exact message of every kind of move (section 1).

**A copy always comes later than its original.** So the machine that recorded a piece of work first is where it came from. What the first record says decides whether the work was put together in the lab or arrived from outside (for example a merge on GitHub's site).

Ideas ruled out:
- *Logins between machines:* builders on Bravo and Charlie run detached from the login that started them, so the trail is lost; it would also mean watching logins.
- *Tools recording hand-offs (BC1):* accurate, but only where a project's tools cooperate, so not automatic.

## Goals

- For any project: a job's start line comes from the machine that made the trunk version it was cut from; its merge line ends at the machine where the trunk first took it in.
- Evidence only. Where the records are missing or unclear, draw what BC3 draws today.
- Nothing new leaves a machine except codes BC3 already sends, a time, and two yes/no answers.

Not goals: plans that live outside git; reviews (unchanged); the page (unchanged); jobs that started before BC4 went live.

Anti-goals: a line the records do not support; any record's message, path, name, email or remote leaving the machine; a cost a machine would notice; BC3's answers ever made worse by BC4's work.

## 1. What each machine reports (`skill/scripts/probe.py`, `collector.py`)

| Where | Field | Meaning |
|---|---|---|
| repo | `entered` | a list of `[code, at, made, sent]`, one per code of `main_codes` that has a record: `at` is the machine's time (whole seconds) of the first trunk record that took that commit in; `made` is true when that record says the work was put together here; `sent` is true when this machine also has a record of sending it to the trunk's remote. `null` when the records cannot be read (bare repository, records switched off, the `reftable` format) or BC4's work failed. |
| worktree | `base` | the code of the newest first-parent trunk commit its head contains (where the job was cut from); `null` without a trunk, when that commit is not among the commits behind `main_codes`, or when unknown |

**Records read.** The files `logs/refs/heads/<t>` and `logs/refs/remotes/origin/<t>` for each trunk name `t` (main, master, trunk, develop) in the repository's common folder. A dedicated reader: each folder on the way opened without following links, the file opened without following links and without blocking, refused unless it is a regular file owned by the collector's user; at most its last 256 KiB, the partial first line dropped, each line decoded on its own (a bad line is skipped), lines over 4 KiB skipped. A line is `<old> <new> <name> <<email>> <time> <zone>\t<message>`. Only the two ids (checked as 40 hex), the time and the start of the message are used; nothing else is kept, logged or sent.

**What a record takes in.** Newest line first, for at most 150 lines per file: a line whose old and new differ takes in `rev-list --first-parent -n 200 <new> ^<old> --` (just `<new>`'s line, bounded, when old is zeros), plus the other parents of any merge among them. Only commits of the set behind `main_codes` are looked for; every line in the window is read, so a reset away and back cannot hide the earliest record. A line is immutable, so its answer is kept in memory by its two ids and each line is asked about once. A line git cannot answer (a missing object) is skipped. Clamp: a line dated more than 90 days ago or more than a minute ahead of the machine's clock is ignored.

**Made here (a list; anything else is not).** A message that:
- starts with `commit`, `cherry-pick`, `revert`, `am` or `rebase (finish)`;
- is `merge <source>` where the source is not a trunk name on a remote (`origin/main`, `lab/master` and so on);
- is `fetch … <source>:<trunk>` or `pull <remote> <source>` where the source is not a trunk name (this covers `fetch . lane:main` and merging a job branch fetched from GitHub; a local `fetch . <trunk>:<trunk>` copy also counts as made here);
- or is `update by push` in `logs/refs/remotes/origin/<t>` (this machine sent it).

Everything else, including `clone`, a bare `pull`, `fetch` of a trunk, a received `push`, `branch: Created from`, `branch: Reset to`, `reset: moving to`, and an empty message, is not made here. A source is recognised by its name alone: the last part of a ref (`origin/main` → `main`) or a bare name.

`sent` is true when a line of `logs/refs/remotes/origin/<t>` with the message `update by push` took the commit in.

**`base`.** For each worktree with a trunk: `merge-base <head> <trunk ref>` for each trunk ref, keeping the newest result that is among the commits behind `main_codes`. Kept in memory by head and trunk tip; not asked again until either moves.

**Isolation and cost.** BC4's work runs after BC3's answer is complete, in its own `try`, with at most 20 seconds and 300 git commands per question. If it fails or runs out, `entered` and `base` are `null` (or kept from the last good answer), and BC3's answer and its retry timing are untouched. Expected cost on the lab's largest repository: 150 to 300 commands once, then a few per new record.

**Git commands.** BC3's list plus `merge-base` (read-only), with the same environment, limits and safeguards.

**Report size.** `entered` counts toward BC3's 400-code and 60,000-byte limits (both checks, collector and hub) and is dropped before `main_codes` when a report must shrink.

**Validation.** Collector and hub check exactly: codes in BC3's code format, no repeats, at most as many entries as `main_codes`, `at` an integer in range, `made` and `sent` true or false, `base` a code or `null`. A report with BC3's fields and neither new one (a BC3 collector) is accepted, so machines can be updated one at a time; in a report with BC4's fields, every repo carries `entered` and every worktree `base`, or the report is refused. The hub is updated first.

## 2. What the hub infers (`skill/scripts/hub_store.py`)

- **Clock.** Each `at` is moved by the machine's known clock offset. A machine with no offset yet is used as is.
- **Origin of a code** (per project, across all machines):
  1. If any record says `made` and `sent`, the earliest of those.
  2. Else, if any says `made`, the earliest of those.
  3. Else none: the work came from outside the lab.
  A record that is not `made` never beats a `made` one unless it is more than 60 seconds earlier after correction; then there is no origin (unclear).
- **Start.** When BC3 draws a build link, its sender becomes the origin of the builder's holder's `base`, if there is one, it was recorded at most 7 days before the lane was first seen, and the holder's head contains no other lane's recorded tip (a stacked job). Otherwise the home, as today. A link whose sender and builder are the same machine stays hidden.
- **Merge.** When BC3 finds the merge, its receiver becomes the origin of the tip, if there is one. If not yet, the hub waits while a machine with a trunk and readable records lacks the tip and has not reported since the tip appeared, for at most 10 minutes (a deadline kept in the lane's state). Inference also runs on the hub's regular pass when a deadline has passed, not only when an inventory changes. After the wait it draws BC3's choice. A merge link whose two ends are the same machine shows as BC3 shows it today, as a label on that machine's row.
- State, bounds, fault handling and the event shape are BC3's, plus the wait deadline.

## 3. Page

No change: a link between two machines is already drawn as a line with its label.

## What the owner will see

- A project led from Alpha and built on Bravo: Alpha to Bravo when a job starts building on Bravo; its build and review labels on Bravo's row; Bravo (or the reviewer) to Alpha when Alpha merges it.
- Lab Ops: as today (Alpha plans and merges; builders on Bravo or Charlie).
- A project merged on GitHub's site: the merge stays where BC3 puts it.
- A merge line can take up to 10 minutes to appear when the merging machine reports late.

## Limits

- Only records still on the machine count: a deleted branch or removed remote takes its records with it; git drops records after 90 days.
- Bare repositories, records switched off, and the `reftable` format give no records: BC3's behaviour.
- A trial merge into a local trunk that is never sent can be taken as the origin when no machine sent it.
- A cherry-pick, or a patch with the same change, counts as made where it was applied.
- A copied repository (restored backup) carries its old records; times are clamped but a copy made within 90 days could still mislead.
- A rebase that had to resolve a conflict changes the code (as in BC3).

## Tests (for the builder)

Real throwaway repositories, invented content: the led-from-Alpha flow (Alpha merges a job branch fetched from a bare hub and pushes; Bravo fetches and cuts the next job); the Lab Ops flow (`fetch . lane:main`, bundle-clone builder); merged outside (a third repository pushes the merge; Alpha and Bravo fetch); a trial merge never sent; a stacked job; every message kind in section 1; missing, empty, expired, future-dated, long and malformed records; links; `reftable`; records switched off; clock offsets and the 60-second rule; the wait, its deadline and the regular pass; mixed BC3 and BC4 collectors; size limits; BC4 failing without touching BC3's answer; the command and time caps. The hub's inference is tested with recorded reports, as BC3's.

## Left to the builder

Data structures, batching inside the caps, test names.
