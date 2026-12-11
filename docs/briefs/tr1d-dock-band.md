# TR1d: the dock reserves the island band only when it reaches the top (review 246 F1, F2)

TR1c gave the dock header `.dk-hd` a 240 px end padding at 560 px and wider, in every dock state. The collapsed strip and the expanded dock sit at the bottom of the screen, where the island never is, so at 669 px the collapsed strip wraps to two lines and takes about 40 px. Separately, the maximised header's `min-height: calc(env(safe-area-inset-top) + 120px)` adds the safe area a second time, because the maximised dock already pads its top by the safe area.

Files: `skill/assets/ops/dock.css` and tests under `tests/js/`. Page only.

1. The clear-zone padding (`padding-inline-end: var(--island-clear, 240px)`) and the wrapping apply only when the dock reaches the top of the screen: the maximised dock (`.dock[data-state="max"]`) and the full-screen graph (`.dock.fill`). For the collapsed and expanded dock at the bottom, the header is exactly as it was before TR1c, including `nowrap` where it had it.
2. The maximised header's minimum height counts the top safe area once: `min-height: 120px` inside a dock that already pads its top by the safe area, so the header still ends at or below `safe area + 120 px`. Check every state where the maximised dock has no safe-area top padding, and keep `safe + 120` there.
3. Everything else from TR1c is unchanged.

## Tests (RED first)

- At 669×786: the collapsed and expanded dock headers have no 240 px end padding and do not wrap. The maximised and fill headers keep it.
- The maximised header's bottom edge is at or below `safe + 120` for safe areas 0 and 24, but never lower than needed (`2 × safe + 120` is refused).
- The TR1c tests still pass.

## Bar

Page only. A Claude CLI reviewer reviews it on another machine, and the lead checks `/ops` at 669×786 and 786×669.
