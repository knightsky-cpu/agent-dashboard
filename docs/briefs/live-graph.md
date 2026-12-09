# Live graph (owner decision 2026-12-09)

The owner ran a flood test: 17 Codex writers at once across the lab, each in a tmux session `lab-term-story-<n>`. The collectors reported every writer in their process scans and sent their session and tool events, yet the holo graph showed **no new nodes**: a few existing nodes lit up once and then sat idle. The owner's words: "this is a live activity visualization: new nodes should be appearing, old nodes should be disappearing and traces between machines and agents should be firing in real time".

Cause found by the lead (reproduced in Node with invented data): `matchProcs` (`skill/assets/ops/js/match.js`) lets a recorded agent claim every process whose normalised label **starts with** the agent's key, so a record whose key is a prefix of `labtermstory1` swallows every writer, and their hook events attach to that record's node. Separately, the graph draws every recorded agent whether or not it is doing anything, so idle records clutter it.

Approved: three passes. LG1 is page-only; LG2 and LG3 change the collector, hub and page and get the full security bar.

## Pass LG1: live nodes on the Graph page (page-only)

Files: `skill/assets/ops/**` and `tests/js/**` only. Other pages (Machines, Pipeline, Run Log, Ops) keep their current agent lists and `matchProcs` unchanged.

1. **One live selector for both graph renderers.** The holo view and the ring view on the Graph page build their agents from one shared, pure selector (no DOM), so they always agree. It replaces their direct use of `hookMachines` for node lists. Machine cores (clusters) always stay, even with no live agent.
2. **Exact naming on the graph.** On the graph, a process group belongs to a recorded agent only when its normalised label **equals** one of the record's keys (`match` or `name`, same normalisation as `matchProcs`). Every other process group is its own node, named by its label, with its tool. Hook identities attach to nodes through these graph groups (by pid, as `hookMachines` does), so a writer's events light the writer's own node.
3. **Only active agents are drawn.** A node is *active* when its status is `busy`, `wait` or `review`, or when an event was attributed to it in the last 60 seconds (the same attribution the graph already uses for comets, so `lastObserved`). It is *idle* otherwise (`idle`, `check`, `off`, no status).
   - A node that has been idle for **60 seconds** (owner's value) leaves the graph: it fades out (about 1 second) and is removed, with its labels, info rows and keyboard keys.
   - A node that becomes active appears at once with a fade-in (about 1 second). This includes a hook-only node created by its first event (session or tool), so a new agent appears the moment its first event lands, before the next process scan.
   - When a hook-only node is later matched to its process group, it keeps its place and does not fade out and back in.
   - On page load, an agent counts as active only from evidence in the loaded state (status, or an event in the last 60 seconds by the event's own time); recorded agents with neither are not drawn.
   - Removed nodes leave no cache behind (the existing rule); a node that comes back is a new appearance.
4. **Lists follow the graph.** The holo agent keys (`hv-agent-keys`), the busy/waiting info panel, the machine bar counts ("N agents") and the ring view's lists count and list only drawn nodes. A focused or selected node that leaves the graph clears the focus without errors.
5. **Unchanged:** comets, ribbons and edges keep their current meaning and honesty rules (nothing drawn that was not observed); camera, rotation, stale-host handling, the PG4c `data-anim` rule and the no-flicker rule (any attribute a painter sets per frame on patchHTML markup is listed in `data-anim`).
6. **Timing:** the fade and the 60-second idle clock run from the page's own clock; the renderer must keep animating while a fade is in progress even if no data arrives, and must not repaint the page every frame when nothing is fading.

Failing tests first (invented machines and labels only, for example `alpha`, `lane-1`, `lab-term-story-1`):
- a record keyed `lab` plus five `lab-term-story-*` processes gives six graph nodes (the record only if active) and five inferred writer nodes; `matchProcs` and the Machines page are unchanged;
- an exact label match still names the record's node;
- an idle recorded agent with no recent event is not drawn; a busy one is;
- a node idle for 59 s is drawn, at 60 s it starts fading and is then gone; activity returns it with a fade-in;
- a hook-only node appears on its first event and keeps its slot when its process group arrives;
- the event attributed to a writer refreshes the writer's own node, not a record's;
- agent keys, info rows and machine counts list only drawn nodes; focus clears when its node leaves;
- both renderers use the same selector (same node ids for the same state).

The lead checks visually on the live dashboard with a small burst of agents before merge.

## Pass LG2: faster arrival (collector and server; security bar)

To be briefed after LG1: process scan 15 s to 5 s by default, and the `/live` refresh and page poll brought in line, without raising collector CPU noticeably.

## Pass LG3: hand-off traces (collector, hub and page; security bar)

To be briefed after LG1: a new `handoff` event that an orchestrator records through the collector inbox (sending agent, target machine and session label, nothing else), carried by the hub, and drawn as a trace from the sending agent to the receiving agent across machines when it arrives; existing subagent and message links animate the same way.
