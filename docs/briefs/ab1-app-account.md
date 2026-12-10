# AB1: the desktop app's Claude account on the Accounts panel

**Owner report (2026-12-10).** The Alpha has two Claude sign-ins. The CLI uses one account, and the panel shows the Alpha on that account's card correctly. The desktop app uses a different account, and the panel never shows the Alpha on that account's card. The owner approved this fix: the Alpha appears on both cards.

**Facts (lead check, 2026-12-10).**
- The collector's account check runs the CLI, so the command reading names the CLI's account (fingerprint and masked email).
- The Alpha's status-line reading comes from the desktop app's sessions. It has meters but no account (`state: unknown`).
- Its weekly meter's `resets_at` equals, to the second, the weekly `resets_at` in the command readings of the four machines that share the app's account. It equals nothing in the CLI account's readings.
- The status line is drawn rarely (the last reading was 15 h old), but a weekly reset time is fixed until that reset passes.

## The change

Files: `skill/assets/ops/js/accounts-model.js` and tests under `tests/js/`. Page only. No server, collector or reading change, and nothing new is read on any machine.

1. **The app link.** In `claudeCards`, for each machine whose Claude `statusline` reading has a meter that meets all of these:
   - the window is `7d` or `5h`;
   - `resets_at` is a finite number later than `now`;
   - `resets_at` equals, within 1 second, the `resets_at` of a meter with the same window in another machine's **command** reading;
   - that other reading is `signed_in` with a fingerprint;
   
   the machine joins that fingerprint's card as an extra member labelled `<name> · app`.
2. **Never a guess.**
   - If the matches point to more than one fingerprint, there is no link.
   - If the matching fingerprint is the machine's own command fingerprint, nothing is added; it is already on that card.
   - A machine with no command reading of its own can still get the app link.
   - A reset time in the past never links.
3. **Display only.** The app member adds only its label to the card's machine list, after the card's own machines.
   - It never changes the card's account, meters, read time, status or note.
   - Its status-line meters never become the card's reading.
   - The machine's own card (from its command reading) stays exactly as today.
4. Everything else is unchanged: Codex and agy cards, signed-out text, sorting, the chip, nothing in the top-right corner, and no flicker.

## Tests (RED first)

- The Alpha's status-line weekly reset equals the B-group command reset: the card reads "Bravo · Charlie · Delta · Echo · Alpha · app", and the Alpha's own card is unchanged.
- The 5h window matches alone.
- No exact match (a 2-second gap) gives no link.
- A past reset gives no link.
- Two fingerprints match (ambiguous): no link.
- A match to the machine's own fingerprint gives no duplicate.
- The match must be to a command reading: a match to another status line gives no link.
- A signed-out or unknown-account command reading never links.
- The app member never changes the card's meters, `asOf`, account or status.
- A machine with only a status-line reading still links.

## Bar

Page only. A lead Claude reviewer reviews it, and the lead checks the live Accounts panel after deploy.

## AB1b (lead review)

The card joins machine names with ` · `, so the label `<name> · app` reads as a separate machine called "app". Use `<name> (app)` instead, everywhere the brief says `<name> · app`, and update the tests to match. Nothing else changes.
