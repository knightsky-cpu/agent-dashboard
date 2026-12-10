# Pass FT2e: the terminal page's timers (owner, 2026-12-09)

After FT2 to FT2d went live (df7b38e), every terminal tab on the owner's phone showed "Connected" over a blank pane on all five machines; rolling back to 6be75f4 fixed it. The owner asked for the fix overnight and will test it on the phone before anything merges.

Root cause (lead's Claude investigator, reproduced in Chromium and WebKit with the real page, the real gateway on real tmux and a reverse proxy): `terminal/web/socket.mjs` stores the timer functions as `later`/`cancel` (defaults `setTimeout`/`clearTimeout`) and calls them as `this.later(...)`. A browser's `setTimeout` throws when its `this` is not the window ("Illegal invocation"; WebKit: "Can only call Window.setTimeout on instances of Window"); Node ignores `this`, and every test passed fake timers. FT2b put `this.later` on the output path (the ack timer in `onmessage`), so every output frame threw before reaching the pane and no ack was sent. The same call in `retry()` (since W2) meant a closed socket never reconnected.

Fix: the defaults wrap the timers (`(fn, delay) => setTimeout(fn, delay)`, `timer => clearTimeout(timer)`). Nothing else changes. Regression test `tests/js/terminal-ft2e-web.test.mjs` installs browser-strict timers and builds a Connection with the defaults (output reaches the pane and is acked; stop cancels; a closed socket reconnects). Files: `terminal/web/socket.mjs`, the new test.

Open: the live trace also showed no pong and a close after ~26 s; the investigator could not reproduce that locally (both browsers answered pings with the broken page). Check it on the phone after deploy.
