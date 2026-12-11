# TR1c: nothing in the island band on unfolded screens (owner standing rule)

The owner's standing rule (TR1): nothing in the app's top-right corner, in any orientation, when the iPhone Duo is unfolded. TR1 cleared the header and TR1b the Accounts button and the wide inspector. TR1b's audit listed the rest. The owner asked for them to be fixed.

**The band.** At viewport widths of 560 px and above (unfolded), the band is the rectangle from `x = viewport width - 240 px` to the right edge, and from the top down to `120 px` plus the top safe area. No control, count or status text may overlap it. Below 560 px (folded) nothing changes.

Files: `skill/assets/ops/*.css` and, only where markup must change, the matching `skill/assets/ops/js/*.js`, plus tests under `tests/js/`. Page only. List every file you change in the report.

1. **Top-anchored overlays start below the band.** At 560 px and above, every overlay anchored to the top of the viewport starts at or below `calc(env(safe-area-inset-top, 0px) + 120px)`, and its max-height shrinks by the same amount so its bottom edge does not move. This covers:
   - Board and Spectrum cards (`.pv-card`);
   - the general inspector at every width from 560 px (TR1b already moved it from 900 px);
   - the holo details panel;
   - the Ops pipeline role and port popover;
   - the Inbox card;
   - any other top-anchored overlay you find. List them.
2. **Rows that reach the band keep clear of it.** At 560 px and above these rows get `padding-inline-end: var(--island-clear, 240px)` (as TR1 did for the header), or are left-aligned, whichever keeps each control whole:
   - the Network view's LAN / Tailnet / Both switch row;
   - the Graph's Max/Restore group;
   - the Ops dock's Hide control and the maximised dock's busy, waiting and hand-off counts;
   - the maximised Ring roster counts and Legend.
   
   A row's items may wrap, but none may enter the band.
3. Everything else is unchanged:
   - folded layouts below 560 px;
   - TR1's header clear zone;
   - KF1's focus rules;
   - card behaviour (open, close, toggles, Inspect agent);
   - no flicker (`data-anim`).

## Tests (RED first)

- For each overlay in 1: at 560 px and above its top is at least 120 px plus the safe area, and its max-height accounts for that; below 560 px it is unchanged.
- For each row in 2: the clear-zone padding (or left alignment) applies at 560 px and above, and not below.
- Existing card, inspector, dock, Graph and Network tests still pass.

## Bar

Page only, under "use first, harden later". A Claude CLI reviewer reviews it on another machine. The lead checks it visually at 669×786, 786×669, 951×669 and 1440×900, and at 382×562 for the folded layout.
