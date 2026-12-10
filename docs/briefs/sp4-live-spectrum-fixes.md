# SP4: live Spectrum fixes (owner, 2026-12-10)

The owner reported that the live Spectrum (SP3) looks broken. The lead checked the hub's real data, counts only, with the owner's OK.

The live view drew the data correctly, but:

1. **The usage check leaks.** Our own 5-minute account usage check (`claude -p /usage`, tagged `LAB_ROLE=account-reader`) shows on one Linux machine as a 3-second Claude `session.start`/`session.end` pair from the session-file adapter (`ClaudeRegister`). A machine with no agents then shows activity.
2. **Tiny counts become towers.** Height scales to the single busiest second anywhere, so two events look like a burst when nothing else is happening.
3. **Busy agents look dead.** An agent that is thinking, or running one long command, sends no hook events, so its channel looks flat although the Board counts it active.
4. **Off agents crowd the card.** The channel card lists off agents among active ones.

Two lanes with disjoint files, on branch `mn/sp4` (base main ec2d386). TDD as always: each behaviour starts with a test that fails on main.

## SP4a: the usage check never becomes a session (collector; security bar)

Files: `skill/scripts/accounts_feed.py`, `skill/scripts/collector.py`, and their tests under `tests/`.

**How it fails today.**
- `CommandRunner.ignored(pid)` (`accounts_feed.py`) is true only in two cases:
  - while the check's process group is active (the pid is the group, or `os.getpgid(pid)` is in it);
  - for the tracked direct child, with its start key.
- `ClaudeRegister` (`collector.py`) polls Claude's per-process session files every adapter interval and asks `ignored(pid)`.
- If the Claude process is not the direct child, or the group has already ended, `ignored` returns false and the register file is reported as a session. The session file can still exist after the process has exited.

**Required behaviour.**
1. **Remember.** Once `ignored(pid)` answers true because the pid belonged to an active check group, it keeps answering true for that pid, with the same process start key, after the group ends.
   - Keep at most 256 remembered pids, each for at most 15 minutes, using the monotonic clock.
   - A pid reused by another process, which has a different start key, is not ignored.
2. **Dead at first sight.** A Claude register file whose pid is not running when `ClaudeRegister` first sees it emits nothing: no `session.start`, and so no `session.end`.
   - Use the start-key helper the collector already uses (`proc_start_key`, passed to `CommandRunner` as `start_key`).
   - A register first seen while running keeps today's start, update and end behaviour.
3. **Nothing else changes:** hook events (the `lab.role` check already exists), the Codex adapter and the event contract.

**Tests** (invented pids and fake start keys; never the real probe, never real processes except those the test itself starts):
- a check whose Claude process is a grandchild in the group, seen while active and still in the session dir after the group ends: no session events at all;
- a register first seen after its pid has exited: nothing emitted;
- a reused pid with a different start key: reported normally;
- the remembered set's cap and expiry;
- every existing `ClaudeRegister` and accounts test still passes.

Each named control (remember, start-key match, cap, expiry, dead-at-first-sight) must kill its mutants.

## SP4b: a calmer, truthful live view (page only; page bar)

Files: `skill/assets/ops/js/spectrum.js`, `skill/assets/ops/js/store.js` (stream retention only), `skill/assets/ops/js/board.js` (card only), `skill/assets/ops/pipeline.css` if needed, and tests under `tests/js/`.

1. **Scale floor.** Live height scales to `max(8, busiest live slice)` events per second, instead of the busiest slice alone.
   - One or two events then read as small ticks.
   - A genuine burst still reaches full height.
   - Name the constant `LIVE_SCALE_FLOOR = 8`. The 60-minute view is unchanged.
2. **Working glow.** In live mode, a slice where the channel's latest busy reading is above 0 is drawn at least at height `LIVE_BUSY_FLOOR = 0.16` (quiet stays 0.075), even with no events. A thinking agent's channel visibly hums instead of lying flat.
   - Busy readings arrive about every 15 s. Widen the lookup from 10 s to 20 s: a reading counts for slices up to 20 s after it.
   - Keep the retained `streamBusy` window to match: `98` becomes `108` in both places in `store.js`.
   - Stale channels keep today's gap and dimming. Busy points (the dots) stay as they are.
3. **Note text.** The live note reads `Height: events/s · glow: busy agents · live 90 s`.
4. **Card: active first.** In `boardCard`, which the Board and the Spectrum share, list every agent that is not off first, in today's order, then the off agents.
   - When a machine has any off agents, they sit behind one toggle button `Show N off` / `Hide off`, collapsed by default.
   - The toggle state is per card and survives re-renders.
   - It follows the no-flicker rule: painter-owned attributes carry `data-anim`.
   - Only the toggle is new and clickable.
   - The card's headline count (`3 active · 13 off`) is unchanged.

**Tests**:
- scale floor: two events give a small height, and a 40-event slice gives full height;
- busy floor: a busy reading 18 s old lifts the slice, a 21 s old one does not, and a stale channel stays a gap;
- `streamBusy` keeps a reading 108 s back;
- the note text;
- card order, the toggle's labels and state across a re-render, and no off agents shown while collapsed;
- the existing Spectrum, Board and pipeline tests still pass.

The lead checks the page visually before merging.

## Not in SP4

The 60-minute view, the hub, and the Board's stage layout. Do not touch `live.py`, any route, any port or any host check.

## Lead ruling after SP4a's stop (2026-12-10)

`tests/test_fix_fc_commands.py::test_active_pid_with_initially_missing_start_key_stays_ignored` asserts that after the group ends, the pid whose start key was missing at spawn is no longer ignored. That assertion predates remembrance; its purpose is pid-reuse safety.

- Remembrance stores the start key read while the group was active. If that read returns `None`, nothing is remembered.
- Update that one assertion:
  - after the group ends, the same pid with the same key read while active stays ignored;
  - add the companion case: the same pid with a different key afterward is not ignored (reuse).
- Leave every other existing assertion as it is.

## SP4b2: toggle style (lead, after the visual check, 2026-12-10)

The `Show N off` / `Hide off` toggle (`[data-board-off-toggle]`) renders as the browser's default grey button.

- In `skill/assets/ops/pipeline.css` only, style it like the card's own controls:
  - dark (`#0a0d1c`, or transparent with a `1px solid #1c2340` border, radius 8px);
  - text in `var(--c)` at 12px mono;
  - `min-height:44px`, with a little vertical margin;
  - the existing `.pv-card button:focus-visible` outline.
- **Exception granted:** a style-only change, checked visually by the lead, so no failing test is required.
- Run the JS suite to show nothing else changed.

## SP4c: the live view becomes a real stream (owner, 2026-12-10; replaces SP4b's live drawing)

The owner's words: "why are we not just feeding this specific graph the live Run log data and agents starting. this should be similar to the holo graph when an agent starts it put on the line as a plot but all activity runs the rise and fall, the rise and fall of the wave should be more distinguishable … there is not that many agents running … it shouldnt be repeating the same agents over and over … this should be as close to live poll as possible for activity and stream the data not in slices, i asked for it to be live stream".

SP4b's live drawing (one-second slices, busy floor, a busy point per slice) read as a flat glowing bar with a beaded line, so it is replaced. Keep SP4b's card changes and SP4b2's toggle style. The 60-minute view is unchanged.

Files: `skill/assets/ops/js/spectrum.js`, `skill/assets/ops/js/store.js` (the live stream fields only), and tests under `tests/js/`.

1. **Events, not slices.**
   - For every Run Log activity event (`ACTIVITY_KINDS`) on a lab machine, the store keeps `[t, kind, id]` per wire for the last 100 s. Deduplicate by id. Cap: 600 per wire, keeping the newest.
   - `t` is when the event happened, on the hub clock: the event's host time `ts` plus that host's `offset_s` from the snapshot, clamped into `[ts_ingest - 10, ts_ingest]`. If either value is missing, use `ts_ingest`.
   - This places events at their real moments instead of in the hub's 3-second pull clumps.
   - Replace the per-second `streamActivity` counts and the `streamBusy` use in the live view. Remove the live arrival sparks.
2. **A continuous wave.**
   - Each channel's height along the time axis is the sum of a smooth bump per event: a raised cosine 6 s wide (3 s each side), peak 1.
   - Sample it at the drawing's resolution, at least every 0.25 s of time across the 90 s window; never in 1 s slices.
   - Draw height = `0.075 + 0.925 * min(1, v / max(LIVE_WAVE_FLOOR, peak))`, where `v` is the summed value, `peak` is the largest summed value on any channel in the window, and `LIVE_WAVE_FLOOR = 4`. One event is then a visible small crest, and a burst rises clearly above it.
   - The right edge is the hub's now (the existing median offset). The whole line moves left continuously, sub-pixel per frame, as SP3 already does.
   - An event appears at its real time, a second or so inside the edge, fading in over 300 ms.
3. **Plots only for agents starting.**
   - Each `session.start` and `subagent.start` event in the window is one plot, drawn on its channel's line at its time and height, flowing left with the line. Nothing else draws a point: no busy points and no per-slice dots.
   - Each plot twinkles with its own phase: opacity between 0.55 and 1 over about 1.6 s.
   - At most 40 plots per channel, newest first.
4. **Stale and quiet.**
   - A stale channel keeps today's dimming. Its wave stops at its `staleSince`.
   - A channel with no events shows the quiet floor (0.075).
5. **Note text:** `Height: Run Log activity, live · points: agents starting · live 90 s`.
6. **Motion and performance.**
   - `requestAnimationFrame` only while mounted and visible, as today.
   - Reduced motion: a still frame each second, with no twinkle.
   - Work per frame is bounded by the caps above.
   - The no-flicker rule applies to any DOM the view patches.

**Tests:**
- `t` placement: the offset, the clamp and the fallback;
- the 100 s retention, the cap and dedupe;
- kernel values (peak 1 at the event, 0 at ±3 s, the sum of two close events);
- the height formula with `LIVE_WAVE_FLOOR`;
- the curve sampled at sub-second resolution;
- plots only for the two start kinds, each placed at its event's time and height, capped at 40;
- no busy points;
- stale cut-off;
- the note text;
- reduced motion;
- the existing 60-minute Spectrum, Board and card tests still pass.

The lead checks the page visually against the owner's description before merging.

Not in SP4c: the hub's 3 s pull interval and the 0.5 s stream poll. Both are server settings and an owner decision.

### SP4c additions (owner and review, 2026-12-10)

- **Direction (owner):** "the entire travel of the wave from the side that says 'Time' should be the initial spot things begin and real time stream over time they move to the other side of the graph and it should flow like a rive and not be polluted with repeated data, slices do not work because it forces the graph to plot agents more than once."
  - The edge with the `TIME` label is "now". New activity and new plots enter there and travel across the whole width to the far edge over the 90 s.
  - Each event and each agent start is drawn exactly once, at its own moment. Nothing is drawn per slice or repeated.
  - A test shows one agent start yields one plot whose position moves from the TIME edge toward the far edge as time advances.
- **Review of SP4b, B1 (code defect):** `boardCardHTML` applies the active/off split to every card, so a single off agent's own card shows an empty list and `Show 1 off`.
  - Apply the split and toggle only to cards with more than one agent. Single-agent cards render as before.
  - Add a regression test that opening an off agent's card shows that agent and its Inspect button.
  - This adds `skill/assets/ops/js/board.js` (card only) to SP4c's files.
- **Review of SP4b, n1:** the live `model.summary` matches the new note: `Run Log activity, live · points: agents starting`.

## SP4d: idle flow glow (owner, 2026-12-10; after SP4c lands)

The owner's words: "no river when its quiet as long as density differs the wave heights so it looks like flowing data when it is happening, not make it look like its always on … when there is activity there is, when there isnt there isnt the graph should be idle (idle can have a softly glowing very small animation like a flowing river to show the time still moving so you know that its not stale or static".

Files: `skill/assets/ops/js/spectrum.js` and tests under `tests/js/`.

- **No ambient height.** Height comes only from Run Log events, as SP4c builds it. Quiet stays flat at 0.075.
- **Idle glow.** On every live, non-stale channel, a soft, faint light travels along the line from the TIME edge to the far edge, a few seconds per crossing.
  - It is drawn as brightness only (a short gradient on the stroke, low alpha). It never changes the line's height.
  - It runs whether or not there is activity, so the river visibly moves even when flat.
  - Stale channels get no glow.
  - Reduced motion: none.
- **Tests:** the glow never changes any sampled height. It is absent on stale channels and under reduced motion, and its position advances with time.

### SP4d revised (owner, 2026-12-10; replaces "brightness only" above)

The owner's words: "stale and idle are the same, the machines are being pulled so technically there is activity but thats why i want a very subtle wave of time traveling down the spectral graph … with a soft and subtle glow traveling that manipulates the line slightly and the floor of activity is distinguishable from it … i want the graph alive all the time, idle should show a gentle flow while activity is distinguishable from a machine with no calls."

- **The idle wave moves the line.** On every live channel, a gentle travelling wave flows from the TIME edge across the full width. It is a slow, smooth undulation tied to time, so it moves with the stream and never jitters in place, with a soft glow along it.
  - Its height above the quiet floor is at most `LIVE_IDLE_AMPLITUDE = 0.025` of the draw height.
  - It adds to the activity curve: an idle channel sways gently, and an active one shows its crests riding on the same flow.
- **Activity is always distinguishable.** A single Run Log event's crest (with `LIVE_WAVE_FLOOR = 4`, about 0.31) must stay at least 8 times the idle amplitude. Test this.
- **Connected versus not connected (owner: "how ever if a machine is off and not connected it shows dimmed and no activity").**
  - A channel whose machine the hub is reaching (not stale) always shows the idle wave. A connected machine with no calls looks gently alive, never dimmed.
  - A machine that is off or not connected (stale) shows exactly as SP4c draws it today: dimmed, with no idle wave and no activity after its `staleSince`.
- **Reduced motion:** the idle wave is drawn still, with no travel. Activity is unchanged.
- **Tests:**
  - idle amplitude cap and the 8× margin;
  - the wave advances with time and is identical for equal times;
  - a connected channel with no calls has the idle wave at full opacity;
  - a stale (not connected) channel is dimmed, with no idle wave and no activity after `staleSince`;
  - the activity crest sits on top of the idle wave;
  - reduced motion draws it still;
  - the 60-minute view keeps its stale marking.

## SP4d2: make the idle wave visible (lead, after the visual check, 2026-12-10)

SP4d's idle wave is one cosine across the whole 90 s width, scaled by the row factors. On screen it reads as a slight slope, not a gentle flowing wave. Tune it as follows.

- Wavelength `LIVE_IDLE_WAVELENGTH = 15` seconds of the time axis, so about six gentle swells across the width. The wave is tied to time, so it flows with the stream from the TIME edge, at the same speed as the data.
- `LIVE_IDLE_AMPLITUDE = 0.04`. The margin rule becomes: a single event's crest is at least 5 times the idle amplitude. Update that test.
- Keep the soft glow along the line. Stale (not connected) channels: still no wave and no glow. Reduced motion: still, no travel.
- Files: `skill/assets/ops/js/spectrum.js` and tests under `tests/js/`.
- Tests:
  - between 5 and 7 idle crests across the window;
  - the amplitude cap and the 5× margin;
  - the wave shifts left by exactly the stream's distance as time advances;
  - all the SP4d stale and reduced-motion tests still pass.

## SP4e: usage checks run by the dashboard server are not sessions either (lead, after the live check, 2026-12-10)

**The live check after SP4.** In 11 minutes after the deploy, the Delta still produced two short Claude session pairs. The other four machines produced none.

**Diagnosis** (process ids, groups and names only).
- Each usage-check Claude process on the Delta is its own process-group and session leader (`start_new_session=True`) and a direct child of a Python parent.
- There are two different parents:
  - the collector (`collector.py run`), whose checks SP4a now excludes;
  - the **dashboard server** (`live.py`), whose `accounts_feed.Feed` runs its own `CommandRunner`.
- The collector's runner knows nothing about the server's checks, so `ClaudeRegister` reports them.
- Only the hub machine runs `live.py`, which is why only it leaks.

**Required behaviour: a shared check registry.**
1. **Registering a check.** When any `CommandRunner` starts a tagged check (`LAB_ROLE=account-reader`, its own process group `G`), it creates `<registry>/<G>`, mode 0600, holding the group leader's start key. It removes that file once the group has ended (after reap or kill).
   - `<registry>` is `~/.lab-collector/run/account-checks`, or `$LAB_COLLECTOR_HOME/run/account-checks` when that is set. It is created 0700, with folders made as the existing helpers make them, and never followed through a symlink (`O_NOFOLLOW`).
   - Names are decimal only, contents at most 128 bytes, and anything else is ignored.
2. **Consulting it.** `CommandRunner.ignored(pid)` is also true when the pid's process group has a registry entry whose recorded start key matches that group leader's current start key.
   - When it answers true this way, SP4a's remembering applies exactly as for its own groups: same cap, expiry and start-key rule.
3. **Stale entries.** An entry whose leader is gone, or whose start key does not match, is ignored and removed at most once a minute.
4. **Cleanup.** A runner removes its own entries on shutdown.
5. **Unchanged:** the event contract, `live.py`'s routes, ports, binds and checks (`live.py` itself should need no change), and everything SP4a does.
6. **Security bar.** Never read another process's environment. Use only the runner's own pids and groups, and start keys from `proc_start_key`.

Files: `skill/scripts/accounts_feed.py`, `skill/scripts/collector.py` (only if wiring is needed), and tests under `tests/`.

**Tests** (invented pids, fake start keys, temporary homes):
- a check registered by a second, independent runner (the server's) is ignored by the collector's runner and its `ClaudeRegister`, with no session events;
- a reused pid with a different start key is reported;
- the registry is created 0700 and its entries 0600;
- a symlinked registry or entry is refused;
- bad names and contents are ignored;
- stale-entry cleanup;
- shutdown cleanup;
- every SP4a test still passes.

Each named control must kill its mutants.

## SP4e2: the suite must not depend on LAB_COLLECTOR_HOME (lead, after the rerun, 2026-12-10)

The lead reran SP4e (cb25a69) with `LAB_COLLECTOR_HOME` unset: `env -u LAB_COLLECTOR_HOME TMPDIR=… python3 -I -m unittest discover -s tests -t . -p 'test_*.py'`.
- Result: 42 failures and 3 errors, among them `test_accounts_feed` `SubprocessRunnerTests` (`KeyError: 'cwd'`, `6 != 3` subprocess calls, a truncated-output check) and `test_fix_fc2_commands` `test_f1_scripted_env_is_never_executed`.
- With it set to a temporary folder, the suite passes.

The real home was not touched, but test results must never depend on the machine's environment, and nothing may ever reach the real `~/.lab-collector`.

1. Find why the default registry path changes these tests' behaviour (for example, extra subprocess calls or changed `Popen` arguments when the home is resolved), and fix the root cause in production code or test isolation. Six questions apply.
2. **Isolation.** Every test that constructs a `CommandRunner`, `Feed` or collector uses a registry under a temporary folder, through an explicit parameter or a per-test patch. No test may resolve the real home.
   - Add one guard test that fails if the registry path resolves outside the temporary folder during the suite.
3. **Verification.** The full suite must pass in both forms: `LAB_COLLECTOR_HOME` unset (with `env -u`) and set. Report both counts.
