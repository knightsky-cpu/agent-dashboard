# IO1: Board cards list only working agents; idle and off fold into "Idle/Off"

**Owner request (2026-12-10).** In the cards that pop up from a Board point (and the other Board cards), only active agents are listed. Idle agents move into the collapsed section with the off ones, and that section is renamed "Idle/Off".

**Owner decision.** Waiting agents (blocked, usually on the owner's approval) stay in the main list.

## The change

Files: `skill/assets/ops/js/board.js` and tests under `tests/js/`. Page only. The Spectrum card reuses `boardCardHTML`, so it changes the same way.

1. **Two groups.**
   - **Active:** status `busy`, `review`, `wait` or `check`.
   - **Idle/Off:** every other status (`idle`, `off`, `unknown`, or anything new). Unknown statuses default to Idle/Off.
2. **Cards (`boardCardHTML`).**
   - The main list shows only Active agents, in the current order.
   - Idle/Off agents go into the existing collapsed section. Its toggle reads `Show N idle/off` and `Hide idle/off`, and the section's accessible name says "Idle/Off".
   - When the main list would be empty but Idle/Off has agents, the main list shows `No active agents`.
   - A card with exactly one agent still shows that agent directly, as today.
3. **Counts that sit beside the cards use the same groups**, so the numbers agree:
   - the machine card subtitle reads `N active · M idle/off` (plus ` · stale` as today);
   - the Board's row label reads `N · M idle/off`;
   - the keyboard-list entry reads `<name>, N active, M idle/off`.
   - Stage cards ("Agents at <stage>"), Reviews, Blocked and Flow use the same split.
4. The drawing of points, lines, chains and stages is unchanged. So are the off-toggle behaviour (expanded state per card, focus kept on the toggle), KF1's focus rules, no flicker (`data-anim`), and nothing in the top-right corner.

## Tests (RED first)

- Split: busy, review, wait and check are in the main list; idle, off, unknown and an unexpected status are in Idle/Off.
- Toggle text and the accessible name; the expanded state is kept across refreshes.
- `No active agents` when all are idle or off.
- A single-agent card is unchanged.
- The subtitle, row label and keyboard-list counts agree with the split.
- The Spectrum card shows the same split.

## Bar

Page only. A lead Claude reviewer reviews it, and the lead checks it visually: tap a point, and confirm idle agents sit under "Show N idle/off".

## IO1b (lead visual check of 005fad5)

At phone width (382 px) the Board's row label `N · M idle/off` is cut off as `2 · 2 idl…`.
- Draw `N · M idle/off` when it fits the label width at the current font, measured with the canvas's `measureText` before drawing.
- Otherwise draw `N active`. It always fits, and the card shows the idle/off count.
- Never draw an ellipsis for this label.
- Tests: wide gives the full form, narrow gives `N active`, and neither has an ellipsis.
