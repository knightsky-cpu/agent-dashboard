# BC1: the Board shows the hand-off chain (owner, 2026-12-10)

The owner's words: "the board tab under pipeline page doesnt show the connection … it should show how the [Alpha] leads and connects to build on the [Bravo] and how build connects to review on [Charlie], and review back to the [Alpha] for merge (it should show the hierarchy chain)".

**Owner decisions (2026-12-10):**
- hand-offs are **recorded by the lead** (the dispatcher on the lead machine), marked as lead-recorded, because builders are sandboxed;
- a chain **stays on the Board until its merge hand-off arrives**; it never fades on idle.

**Today.** `lab_handoff.py` (LG3) records a hand-off from the calling agent's own machine, and the page draws it as a trace for about a second. Nothing persistent is drawn, and the lead's tooling never calls it.

There are two lanes with disjoint files. TDD as always.

## BC1-hub (collector side and hub; security bar)

Files: `skill/scripts/lab_handoff.py`, `skill/scripts/collector.py`, `skill/scripts/hub_store.py`, and their tests under `tests/`.

1. **A declared sender.** `lab_handoff.py` accepts an optional `--from <machine-id>`, with the same rule as `--to` (`[a-z0-9-]{1,32}`, address-free). Argument order is free, and nothing else is accepted.
   - When `--from` is given, the line carries `from` (the declared machine) and `declared: true`, beside `from_pid` and `from_tool`. These still name the calling agent, the lead.
   - Without `--from`, the line is exactly as today.
   - With no agent ancestor, nothing is written (unchanged).
2. **The collector** validates the new optional fields exactly (`from` by the machine-id rule, `declared` only `true` and only with `from`), refuses and counts anything else, and emits them through `Spool.emit` and the privacy filter as today.
3. **The hub** accepts `handoff` with the optional `from` and `declared` fields under the same rules, and nothing else new.
   - `/snapshot` gains `handoffs`: the hand-off events of the last 24 hours, newest first, at most 200. Each entry has its id, `ts_ingest`, host id and data.
   - It is built the way `attention` is (AI1), from an indexed query.
4. **Tests:**
   - `--from` given and absent, with bad values and order;
   - the collector's validation of both new fields;
   - the hub accepting and refusing them;
   - the `/snapshot` `handoffs` window, order and cap;
   - the privacy round-trip;
   - every existing LG3 test still passes.

   Each named control must kill its mutants.

## BC1-page (page only; page bar and the no-flicker rule)

Files: `skill/assets/ops/js/store.js`, `skill/assets/ops/js/board.js`, `skill/assets/ops/pipeline.css` if needed, and tests under `tests/js/`.

1. **Labels.** The lead labels its hand-offs `<stage>-<lane>`. `<stage>` is one of `plan`, `build`, `review` or `merge`, and `<lane>` matches `[a-z0-9-]{1,40}`. The page parses only this form; any other label still draws today's trace and never joins a chain.
2. **Store.**
   - The page keeps hand-offs from `/snapshot` `handoffs` and from live events, deduplicated by id, at most 200, so chains survive a reload.
   - A hand-off's **sender machine** is `from` when `declared` is true, and otherwise the event's own machine. Its **receiver** is `to`. Unknown machines are ignored.
3. **Chains.**
   - Hand-offs group into one chain per `<lane>`, ordered by time.
   - Each link goes from the sender machine's row, at the **sender stage**, to the receiver machine's row, at the **receiver stage**. The receiver stage is the label's stage. The sender stage is the previous link's receiver stage in the same chain, or `plan` for the first link.
   - A chain is **complete** when its `merge-<lane>` hand-off arrives. A complete chain stays drawn for 2 more minutes, showing the full loop, then disappears.
   - An incomplete chain stays until its merge arrives, with no idle fade.
4. **Drawing on the Board.**
   - Each link is a persistent curved line in the sender machine's colour, between the two stage points. A small arrowhead marks the receiver end, and a short label `<stage> <lane>` sits at its middle.
   - Lead-recorded links (`declared`) are drawn dashed, so it is clear the lead recorded them.
   - Today's travelling trace still fires when a hand-off arrives.
   - The keyboard list gains one entry per chain, for example: "Chain sp4e: Alpha plan → Bravo build → Charlie review → Alpha merge (complete)".
   - Stale machines keep their existing dimming; their links dim with them.
5. **Rules:**
   - nothing in the top-right corner (owner rule);
   - no flicker (`data-anim` on painter-owned attributes);
   - honesty: only observed hand-offs draw links, and nothing is inferred from timing or names beyond the label form above.
6. **Tests:**
   - label parsing (valid and invalid);
   - sender and receiver resolution, including `declared`;
   - chain grouping and stage order, including a first link with no previous stage;
   - complete chains clearing 2 minutes after merge;
   - incomplete chains never fading;
   - snapshot and live dedupe and the cap;
   - dashed lead-recorded links;
   - the keyboard-list text;
   - unknown machines ignored;
   - stale dimming;
   - the existing Board tests still pass.

The lead checks the Board visually before merging.

## The lead's side (not a builder lane)

After BC1 is deployed, the lead's dispatch calls `lab_handoff.py` on the lead machine:
- `--to <builder machine> --label build-<lane>` when it starts a builder;
- `--from <builder machine> --to <reviewer machine> --label review-<lane>` when it starts a review;
- `--from <reviewer machine> --to <lead machine> --label merge-<lane>` when a review passes.
