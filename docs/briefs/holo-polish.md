# Holo and Ring polish (lane HP)

Owner requests, 2026-12-07, from using the Lab Ops app on the iPhone Duo. They come before the terminal wiring. This is **page-only work**: AGENTS.md section 9's page bar applies, so a surviving mutant blocks only if a user would notice the broken behaviour in normal use.

Branch `p4/holo-polish`, base main as the lead names it. Files:
- `skill/assets/ops/js/holo-view.js`, `skill/assets/ops/holo.css`;
- `skill/assets/ops/js/ring-view.js` (only to share its info panel), `skill/assets/ops/js/dock.js` and `skill/assets/ops/js/main.js` (only what item 4 needs), `skill/assets/ops/js/inspector.js` (only if item 2 or 4 needs it);
- their tests under `tests/js/`.

No server, route or Python change.

Read first: `holo-view.js` (`placeClusterLabels`, the `.hv-pop` card with `closeCard` and the backdrop handler, the `.hv-agents` list), `ring-view.js` (the `.rg-side` panel), `dock.js` (`pick`, `applyUi`, the max state), and `main.js` (`openInspector`, `pageLocked`).

## Pass HP1

1. **Remove the machine tags from the Holo plot (H-1, blocking).**
   - The boxes reading "<machine> · N busy · N agents" drawn on the canvas go away in every view: all machines and a focused machine. They hide the plots.
   - The machine picker below the plot already names and colours each machine. Plot colours, the picker and the HUD stay as they are.
   - The tags' reserved rectangles no longer push agent name labels around.

2. **A popped-out agent card always closes (H-2, blocking).**
   - Report: on the phone, with the Duo unfolded in portrait, some cards popped from Holo plots cannot be closed. The owner has to quit the app to get the graph back.
   - Required: tapping anywhere outside the card closes it, on every size and orientation. The card's close button stays and is always reachable: it stays in view while the card's content scrolls.
   - Find the cause first, with a RED test that reproduces it at the reported size: about 669 × 951 CSS px, and 704 × 786. A tap outside the card must reach the close handler, whether it lands on the backdrop, the padding, the area under the tab bar or the safe area.

3. **Replace the Holo agent list with the Rings info panel (H-3, blocking; owner choice).**
   - The long list of per-agent cards under the machine picker (`.hv-agents`, "All agents" or "<machine> · agents") goes away.
   - In its place goes the same compact info panel that sits beside or under the Ring: its busy and waiting agents, built by the same code where practical (share it rather than copy it). It is filtered to the focused machine when one is focused.
   - Each agent in it opens the same card as tapping its plot.
   - Keep a keyboard path to every agent: the scene's keyboard focus and Enter still reach all agents, idle ones included.

4. **Ring keeps the maximised view when a process is tapped (H-4, blocking).**
   - Report: Graph › Ring, Duo unfolded, maximised view (⤢): tapping a process opens the agent card as intended, but the view drops out of max.
   - Required: the card opens over the maximised Ring, and closing it returns to the maximised Ring. Check that Holo behaves the same.
   - Find the cause with a RED test first.

## Tests and rules

- RED first for each item; every fix gets a regression test that fails on today's code.
- Exception granted: pure CSS geometry is "pending visual inspection". The lead checks every item in the Lab Ops app in the Duo simulator (inner portrait, inner landscape, outer screen) and in a browser at 1440 × 900 before review.
- **Memory rule:** run node as `bash -c 'ulimit -v 6000000; exec timeout 600 node --max-old-space-size=2048 --test --test-timeout=120000 <files>'`, at most two at a time. Tests themselves must not call `timeout` or `ulimit`.
- No change to the Lab Ops app.

Report to `.tmp/lane-hp/report-hp1.md`.

## Pass HP1b · outside tap closes cards in the iOS app

Base HP1 as committed (`74c8a00`). The lead's check in the Lab Ops app on the Duo simulator (inner portrait, graph maximised) passed H-1, H-3 and H-4, but **H-2 fails in the app**. Tapping outside an open Holo card (for example the strip below it) does not close it, and neither does tapping outside the shared inspector card opened from Ring. The close button works.

Likely cause (lead hypothesis; confirm it first): iOS WebKit dispatches `click` only for taps on elements it treats as clickable (one with a click listener on itself or an ancestor below the document, `cursor: pointer`, a link or a form control). A tap on a plain backdrop or padding area produces no `click` at the document, so a document-level click-capture dismissal never runs in the app, though it works in desktop browsers and in tests.

Required:
1. Dismissal works from a tap anywhere outside the card in WebKit on iOS: drive it from pointer events (`pointerdown` and `pointerup` outside the card, ignoring drags and scrolls), or make the dismiss layer a clickable element. Pick the simplest that is robust, and state the choice.
2. It applies to the Holo card and to the inspector card, on Graph (Holo and Ring, normal and maximised) and wherever the inspector opens as an overlay.
3. A drag or scroll that starts outside must not close the card, and a tap outside must not also act on the control under it.

Tests: RED first. Simulate the iOS behaviour in the test DOM, with no synthetic `click` for a tap on a plain element and only pointer events, and assert that the card closes. Keep HP1's tests. Lead visual check in the simulator before review. Page bar. Report to `.tmp/lane-hp/report-hp1b.md`.

## Pass HP2 · Holo names as plain text; the Holo window leaves room to scroll (owner, 2026-12-07)

Base main. Branch `p4/holo-polish-2`, lane HP. Files: `skill/assets/ops/js/holo-view.js`, `skill/assets/ops/holo.css`, and `tests/js/ops-holo-*.test.mjs`. Owner's report, from the Lab Ops app on the Duo:

1. **Name tags become plain text (blocking).** When the Holo is focused on a machine (FOCUS · <machine>), every agent's name tag is drawn on a filled black box (`placeLabels` and the draw loop in `holo-view.js`), and the boxes hide plotted points. Owner, 2026-12-07: "all the name tags should just be text with no black background in holo so you can still see the plots".
   - Keep the names where they show today: every agent of the focused machine, and the selected agent in the all-machines view. Draw each as text only, with no filled rectangle.
   - Keep them readable over the grid and the plots with a dark text shadow or outline (stroke), not a box. Points under a name stay visible around and between the letters.
   - The PLAN … PERSON stage captions in the focused view get the same treatment: text only, no box.
   - Placement may keep today's slot logic, so names still avoid each other and the HUD.
   - Tapping a plot still opens its card, and names stay in the DOM key list.
2. **The page can always be scrolled (blocking).** In landscape (786 × 669, and the Duo's inner landscape 951 × 669) the scene's 16:10 box is nearly as tall as the screen. Once it fills the view, every touch lands on the scene (`touch-action: none`) and rotates the camera, so the page cannot be scrolled back.
   - Cap the scene's height so that, with its top just under the strip header, at least 96 CSS px of the page outside the scene stays visible for touch. That space must not be covered by the header, the tab bar or the side rail.
   - The scene is as tall as that limit allows. Below the limit it keeps today's aspect rule.
   - The rule applies at every size and in the normal and maximised (⤢) views. Use the visible viewport (`dvh`, or the existing `--card-vh` style variables), not `vh`.
   - The camera fit follows the new height: `measure()` already reads the box.

Tests: RED first. For item 1, a focused draw paints every name and every stage caption as text with no filled rectangle behind it (a recording canvas: no fillRect under any label), and the DOM key list still holds every name. For item 2, a geometry test at 382 × 562, 669 × 951, 786 × 669, 951 × 669 and 1440 × 900, in both normal and maximised views, asserts the 96 px of free page and that the scene equals the cap whenever its aspect height would exceed it. The exception for pure CSS geometry ("pending visual inspection") applies; the lead checks the result in the Duo simulator. Page bar. Report to `.tmp/lane-hp/report-hp2.md`.
