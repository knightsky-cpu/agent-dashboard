# BC2: Board chains inferred from git

**Owner decision (2026-12-10).** The Board draws each lane's hierarchy chain automatically, with no labelling by anyone, by inferring it from git. The owner chose this over a launcher tag. BC1's lead-recorded hand-offs stay as a backup and keep their dashed lines. This replaces BC1 rule 5's "nothing is inferred": inference is now allowed, but only by the rules below, and the line style tells the two sources apart.

**Today.**
- Each collector reports `git.worktrees`: for every repo an agent is working in (found from the agents' working folders), its worktrees and clones, each with `kind` (`main`, `linked` or `clone`), `branch`, or `detached` (a 7-hex commit) when HEAD is detached.
- Each `host.sample` process group carries `wt`, the id of the worktree it is working in.
- Lane clones on builder machines are checked out on the lane's branch (for example `mn/ac1`). Review clones are detached at the exact commit under review.
- Nothing links these across machines.

## The signal

### 1. Collector and probe (`skill/scripts/probe.py`, `skill/scripts/collector.py`)

- Each worktree record gains `head`: the first 7 hex characters of the commit its branch points to, or of its detached HEAD. `null` when it can't be read safely.
- Each repo gains `main_head`: the same for `refs/heads/main`, or failing that `refs/heads/master`, read from the repo's common git folder. `null` when neither exists.
- Both are read from git's own files (the loose ref, then `packed-refs`), with the probe's existing no-follow, size and character rules. Git is never run, and no other ref, remote, config or object is read.
- The collector and hub validate both fields exactly (`[0-9a-f]{7}` or `null`) and refuse anything else.
- `git.worktrees` is still emitted on change or every 60 s, so a change in `head` or `main_head` is reported at the next sample.

### 2. Hub inference (`skill/scripts/hub_store.py`)

The hub keeps, for each machine, the latest worktree report and process links. From them it derives **inferred hand-offs**, stored and served exactly like BC1 hand-offs with `inferred: true`, so `/snapshot` `handoffs` carries them and a page reload keeps the chain.

Definitions:
- A **lane branch** is any branch except `main`, `master`, `HEAD`, `dev` and `develop`. Its **lane** is the branch's last path segment, lower-cased, reduced to `[a-z0-9-]`, at most 40 characters (`mn/sp4e` → `sp4e`). A lane that comes out empty is ignored.
- A branch's **home** is the machine where it is checked out in a `main` or `linked` worktree. If more than one machine qualifies, the branch is ambiguous and nothing is inferred for it.
- A worktree is **worked in** while at least one process group's `wt` points at it.

Rules, each emitted at most once per lane and chain:
1. **build:** a `clone` on another machine is on the lane branch and is worked in. Inferred hand-off home → that machine, label `build-<lane>`.
2. **review:** a `clone` on any machine is detached at a commit equal to the lane branch's latest `head` (as last reported by the home or a builder), and is worked in. Inferred hand-off from the last builder (or the home if there is none) → that machine, label `review-<lane>`.
3. **merge:** the home repo's `main_head` equals the lane branch's latest `head`, after a review was inferred or recorded for that lane. Inferred hand-off from the last reviewer → home, label `merge-<lane>`.
4. A new `build-<lane>` after a merge starts a new chain (fixes BC1-R1).
5. If a recorded (BC1) hand-off and an inferred one describe the same step of the same chain, there is one link, drawn solid.

### 3. Page (`skill/assets/ops/js/store.js`, `skill/assets/ops/js/board.js`)

- Inferred links draw **solid**; lead-recorded ones stay dashed.
- Everything else is as BC1: colours, arrowheads, labels, the keyboard list, clearing 2 minutes after merge, stale dimming, no flicker (`data-anim`), and nothing in the top-right corner.

## Honesty and privacy

- Only the fields above are new. Branch names already pass the privacy filter, and a 7-hex commit prefix is not personal.
- No paths, remotes, commit messages, authors or file names are read or sent.
- A step is inferred only when its rule matches. Timing alone, or a name alone, never draws a link.

## Tests (TDD; RED first)

- Probe: `head` for a branch and for a detached HEAD; a loose ref versus `packed-refs`; `main` versus `master` versus neither; symlinked or oversized refs and bad characters refused (`null`).
- Collector and hub validation: exact field rules, with refusals counted.
- Hub inference:
  - each of rules 1 to 5;
  - default branches ignored;
  - an ambiguous home;
  - a clone not worked in;
  - a review at a stale commit;
  - a merge with no review;
  - one inferred hand-off per step;
  - `/snapshot` carries `inferred`.
- Page: solid versus dashed, and deduplication with a recorded link.

## Out of scope

- Holo graph traces for inferred hand-offs (a later pass if the owner wants them).
- Non-fast-forward merges (a merge commit never equals the lane head). The lead merges fast-forward only, and BC1 recording remains the backup.

## Lanes and bar

- **Server (full bar):** `probe.py`, `collector.py` and `hub_store.py`, with their tests. Codex builder on the Charlie, then a Claude CLI security review.
- **Page:** `store.js` and `board.js`, with their tests. Built after the server pass, then reviewed by a lead Claude reviewer.
- **Deploy:** collectors on all five machines and the hub on the Delta. The lead checks visually with the next real lane.

## Lead rulings (2026-12-10, after the first builder stop)

**R1. The shape of an inferred hand-off.** The hub creates it the way it already creates its own events (`_hub_event`). The page's existing BC1 sender rule then still applies.
- `kind` is `handoff`.
- `host_id` is the **sender's** host id.
- `provenance` is `inferred`.
- `source` is `{adapter: "hub", version: "1"}`.
- `host_seq` is null.
- `data` is exactly `{to_host, label, inferred: true}`:
  - `to_host` is the receiver's host id, under the hub's host-id rule;
  - `label` is `<stage>-<lane>`, under BC1's label rule.
- It has no `from_pid`, `from_tool`, `from` or `declared`.
- The collector never accepts `inferred` or `to_host` from any adapter. Only the hub creates them.

**R2. Serving.** `/snapshot` `handoffs` includes inferred hand-offs, under the same 24-hour window, limit of 200 and presence-host filter. Live delivery uses the normal event stream.

**R3. The page.**
- The sender is the event's own machine (`hostMap[host_id]`).
- The receiver is `to` when it is present, and otherwise `hostMap[data.to_host]`. Unknown machines are ignored.
- `inferred: true` with provenance `inferred` draws solid.
- The holo graph keeps ignoring them, because its traces require provenance `observed`. Board only, as the owner chose.

**R4. Fixtures.** The two privacy tests that build worktree inventories directly, `tests/test_fix_fc2_privacy.py` (F7) and `tests/test_fix_fc2e_privacy.py` (hidden placeholder), may be updated to carry `head` and `main_head`. No assertion may be weakened: add the fields to the fixtures and expected values only.

**R5 (after the second builder stop): the hub never reads recorded hand-offs.** The hub works only in collector host ids and needs no machine-to-host map.
- Rule 3, merge, requires a review that the **hub itself inferred** for that lane. A recorded (BC1) review does not count in the hub.
- Rule 5, one link per step, moves to the **page**. The page already has `hostMap` (host id to machine id). When a recorded and an inferred hand-off share a chain lane, a stage, and the same sender and receiver machines after mapping, it draws one solid link.
- `Store` gets no mapping, and no caller files change. The hub tests for rules 1 to 4 use host ids only. The page tests cover deduplication.

## BC2b (review 243 on fae3561: two code defects)

**R6. The lane head comes from the home only.** A branch's head is the latest `head` reported by its home worktree. Builder clones never set it: their work stays uncommitted, so their reports carry the old base, and the collector re-sends unchanged reports every 60 s. (Review 243 F1: a re-sent builder report flipped the head back to the base, which equalled `main_head`, and fired `merge` before `main` moved.)

**R7. A merge needs `main` to move after the review.** The hub records `main_head` at the moment it infers a lane's review. `merge-<lane>` is inferred only when `main_head` later **changes** to equal the lane head. If `main_head` already equalled the lane head at review time, no merge is inferred for that chain.

**R8. A review needs a build, and a shared commit is ambiguous.**
- A review is inferred only for a lane whose current chain has an inferred build.
- If two or more lanes with an inferred build share the head that a review clone is at, nothing is inferred for any of them. (Review 243 F4: stacked lanes at one commit.)
- This replaces rule 2's "or the home if there is none".

**R9. Bounded state.** `meta.inferred_chains` keeps at most 64 lanes. A complete chain is dropped 24 h after its merge. A lane whose branch has not appeared in any report for 24 h is dropped. When the cap is reached, the least recently seen lane goes first. Inference runs only when a host's inventory or process links actually change, never on an unchanged re-send.

**R10. The packed-refs limit.** `packed-refs` may be up to 256 KiB, read in one bounded read and parsed line by line under the same character rules. Loose refs keep the 4096-byte limit. (Review 243 F6: real repos easily pass 4 KiB.)

**Tests (RED first):**
- review 243's reproductions F1, F2 and F4 as regressions;
- provenance, source and `host_seq` asserted for review and merge events too (S17);
- R7: `main` already at the head gives no merge;
- each R9 bound: the cap, the 24-hour drops, and no re-inference on an unchanged re-send;
- R10: a packed-refs file over 4 KiB is read, and one over 256 KiB gives null.
