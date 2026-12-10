# KF1: the keyboard list never pops up after a tap

**Owner report (2026-12-10).** Closing a machine card on the Board, opened by tapping a point, makes a list panel pop up over the Board. The owner asked for it to be fixed.

**Cause.**
- The Board and the Spectrum each have a visually hidden keyboard list (`.pw-a11y`) for keyboard and screen-reader users.
- When a card closes, `close()` moves focus back to the matching entry in that list (`board.js` `close`, `spectrum.js` `close`), whatever opened the card.
- `pipeline.css` opens the list as a full panel on `.pw-a11y:focus-within`.
- So every close, including one from a tap, focuses the hidden list and opens it as a panel.

## The change

Files: `skill/assets/ops/js/board.js`, `skill/assets/ops/js/spectrum.js`, `skill/assets/ops/pipeline.css`, and tests under `tests/js/`.

1. **Remember how the card was opened.** `open(target, keyboard)` already knows: `keyboard` is true for Enter or Space, and for a click with `detail === 0`. Store it with the selection.
2. **Restore focus only for the keyboard.** When a card opened by keyboard closes (close button activated by keyboard, Escape, or the same key again), focus returns to its list entry, as today. When a card opened by a tap closes by a tap, focus does **not** go to the list. The focused close button is blurred, so focus leaves the hidden card.
3. **Show the list only for keyboard focus.** The panel rule becomes `.pw-a11y:has(:focus-visible)`, in place of `:focus-within`, for the Board and the Spectrum (`.pw-spectrum .pw-a11y`). Keyboard users get the panel exactly as today, and a programmatic or pointer focus never opens it.
4. Everything else stays as it is: the card's own focus trap, Escape, Inspect agent, the off-agents toggle, the top-centre card position, no flicker (`data-anim`), and nothing in the top-right corner.

## Tests (RED first)

For both the Board and the Spectrum:
- A tap opens and a tap closes: focus is not inside `.pw-a11y`, and the active element is not the close button.
- A keyboard open, then Escape: focus returns to the matching list entry, as today.
- A keyboard open, then the close button activated by keyboard: focus returns to the entry.
- Opening Inspect agent from a tapped card still never restores focus to the list.
- The CSS panel rule for `.pw-a11y` uses `:has(:focus-visible)` and no longer uses `:focus-within`, for both views.

## Bar

Page only. A lead Claude reviewer reviews it, and the lead checks it visually: tap a point, close the card, and confirm no list appears.

## KF1b (lead review of 81c703a)

In `spectrum.js` `close`, a keyboard-opened card returns focus with the old lookup: the first `[data-spectrum-key]` in the view (the visible legend button when there is one), not one inside the hidden list. The KF1 brief wrongly said "its list entry". The KF1 change sends a keyboard user who opened from the legend into the hidden list, and that opens the list panel for them. Keep the keyboard gating and the pointer blur. Add a RED test: a keyboard open from a legend button, then Escape, returns focus to that legend button, and the list panel stays closed.
