# TR1b: the last web items out of the top-right corner (owner standing rule)

The owner's standing rule (TR1): nothing in the app's top-right corner, in any orientation. On the iPhone Duo the system island covers it. TR1 left two web items for a later pass.

Files: `skill/assets/ops/accounts.css`, `skill/assets/ops/js/accounts-panel.js` (only if the markup must change), `skill/assets/ops/chrome.css`, `skill/assets/ops/dock.css` (only the `.insp` height rules), and tests under `tests/js/`. Page only.

1. **The Accounts "Refresh" button.** `.acc-head` uses `justify-content: space-between`, which puts Refresh at the right end.
   - Refresh sits directly after the "Accounts & usage" title, on the left, at every width (`justify-content: flex-start`, with the existing gap).
   - Its behaviour, cooling state and 44 px touch size from 900 px are unchanged.
2. **The general inspector (`.insp`).** From 900 px it is fixed at `top: 5.4rem; right: 1rem`, so its top edge and close control sit in the top-right corner.
   - Its top becomes `calc(env(safe-area-inset-top, 0px) + 120px)`, below the top 120 px band that TR1 reserves. It still sits on the right.
   - Its `max-height` rules (in `chrome.css` and `dock.css`) shrink by the same amount, so the bottom edge stays where it is today and it still clears the dock.
   - Nothing else about the inspector changes.
3. **Audit.** List every other control, count or status text that a view places in the top 120 px of the viewport, at the right end, at 669×786, 786×669, 951×669 and 1440×900. Do not move them; report them for the lead.
4. Everything else is unchanged: TR1's header clear zone, KF1's focus rules, no flicker (`data-anim`).

## Tests (RED first)

- `.acc-head` is not `space-between`, and Refresh follows the title.
- The `.insp` top is at least 120 px plus the safe area at 900 px and wider, and its max-height accounts for the new top.
- Existing accounts-panel and inspector tests still pass.

## Bar

Page only. A lead Claude reviewer reviews it, and the lead checks visually at the TR1 sizes.
