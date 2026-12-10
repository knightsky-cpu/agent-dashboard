# TR1: nothing in the top-right corner (owner standing rule, 2026-12-10)

The owner's words: "the 'Inbox' cannot be in the header, its blocked by the phones island in every orientation. new standing rule nothing can be located in the top right corner of the application its block on every orientation in unfolded view."

On the iPhone Duo unfolded, the system island (time, Wi-Fi and battery ring) covers the app's top-right corner in portrait and in landscape. Today the header strip ends with the clock, the "updated … ago" age, the stale text and the **Inbox** button, so they sit under the island.

**This is a standing rule for every page from now on:** no control, count or status text in the top-right corner.

Files: `skill/assets/ops/js/header.js`, `skill/assets/ops/chrome.css`, and tests under `tests/js/`. Page only; page bar and the no-flicker rule (`data-anim` on painter-owned attributes).

1. **Inbox moves left.** In every header variant (the strip, the Ops header and the feed-less header), the Inbox slot sits immediately after the Token Meter slot, at the left. Its behaviour, count and card are unchanged.
2. **A clear zone at the right end.**
   - The header strip keeps a clear zone at its right end: `--island-clear`, 240px, applied as `padding-inline-end`.
   - Nothing in the header is right-aligned. The clock, age and stale text follow the title from the left.
   - When the remaining width is too small, items wrap onto a second line instead of entering the clear zone.
   - This applies at every width of 560px and above. Below 560px (folded phone), the existing narrow layout stays, and the clear zone does not apply.
3. **Other top-right elements.** No other view places anything in its own top-right corner within the top 120px of the viewport. Check:
   - the views' tab rows;
   - the Graph's fullscreen button;
   - the Spectrum's mode switch;
   - the cards' close buttons (cards are centred overlays, so this is fine if they stay centred).

   Report every element you find there. Move only the header items listed in this brief, and list the others for the lead.
4. **Tests:**
   - the Inbox slot follows the Token Meter slot in all three header variants;
   - no header child is right-aligned;
   - the clear-zone variable and padding are applied at 560px and above, and not below.

The lead checks visually at the Duo sizes before merging, in both orientations: 669×786, 786×669, 951×669, 1440×900 and 382×562.
