# PBc: purpose-tagged signing, app-only approvals, a 1-hour pass, idle lock (owner, 2026-12-10)

Phase B (PB and PBb) is live, and the owner has tested it. This pass closes the risk review 231 F12 left open and shortens the unlock.

**Owner decisions (2026-12-10):**
- the pass lasts **1 hour** (it was 12 hours);
- an **idle lock after 15 minutes** with no typing and no new tab;
- **Approve** shows a native app sheet, *"Approve device <name>?"*, with a **matching code** that the new device also shows, before Touch ID;
- approvals come **only from the Lab Ops app's device key**, never from a browser passkey.

**Why.** Today the app signs an opaque 32-byte hash under one fixed Touch ID text for sign-in, unlock and Approve. A page served by a compromised hub could therefore turn an unlock tap into an endorsement of its own key, which would be lasting access. After PBc the app reads the statement it signs, shows its purpose, and tags the signature with that purpose. Agents accept an endorsement only with the `approve` tag from an app device key.

There are three lanes with disjoint files. All are built by the lead's own Claude subagents under the terminal rule. TDD as always: every behaviour starts with a failing test.

## The shared contract (all three lanes build to exactly this)

Encoding: `b64url` is unpadded base64url. All text is UTF-8. Statements contain no `\r`.

1. **Device-key message, version 2:**
   `lab-term-devicekey-v2\n<purpose>\n<origin>\n<b64url SHA-256(statement bytes)>`
   - `<purpose>` is `unlock` or `approve`.
   - `<origin>` is the terminal origin, which the app supplies itself and never takes from the page.
   - The app hashes the statement **it parsed itself**; it never signs a hash handed to it.
   - Signature: ECDSA P-256 SHA-256, DER encoded, the same as today.
2. **Unlock statement:** the existing pass,
   `lab-term-pass-v1\n<origin>\n<b64url 65-byte P-256 session key>\n<expires ms>\n<b64url 32-byte nonce>`, unchanged.
3. **Approve statement, version 2:**
   `lab-term-endorse-v2\n<origin>\n<canonical owner key>\n<label>`
   - `<canonical owner key>` is the existing canonical JSON:
     - a device key: `{"kind":"devicekey","publicKey":"<b64url 65-byte point>"}`;
     - a passkey: `{"kind":"passkey","credentialId":"…","publicKey":"…"}`.
   - `<label>` is the target device's label as the hub stores it: 1–40 characters, by the hub's existing `validLabel` rules, with no newline.
4. **Matching code:** the first 4 bytes of `SHA-256(canonical owner key)`, as 8 upper-case hex digits in the form `XXXX-XXXX`.
   - The app's sheet shows the code for the key in the approve statement.
   - The device being approved shows its own code (see the web lane).
5. **Bridge request, version 2:** `{action:'sign', purpose:'unlock'|'approve', statement:<string>}`, with exactly these keys.
   - Reply: `{publicKey, signature}` as today.
   - Errors: as today, plus `refused` for a statement that does not parse or names another origin.
   - The version 1 request `{action, ceremony, challenge}` stays for `register` (pairing and adding a key) and for the raw-challenge `assert` the hub uses at sign-in or step-up **without** a pass.
6. **Pass lifetime:**
   - The page mints passes 1 hour long.
   - `PassAhead`, the hub and agent maximum, becomes **1 h 2 min**.
   - The app refuses to sign an unlock statement whose expiry is in the past, or more than 1 h 2 min ahead of its own clock.
7. **Idle lock: 15 minutes.**
   - The page drops its pass, and the hub drops its stored pass for that session, after 15 minutes with no input to any pane and no new tab.
   - The next agent action asks for one Touch ID, as at start.

## PBc-ios (the Lab Ops app repository, branch `pbc-purpose-signing` from `ios-network-btop`)

Files: `LabOps/TerminalKey.swift`, `LabOps/DeviceKeyBridge.swift`, `LabOps/SettingsView.swift`, a new `LabOps/ApproveSheet.swift` if needed, and tests under `LabOpsTests/`.

1. **Parse version 2 requests.** The bridge accepts the version 2 request and parses the statement strictly, by purpose:
   - `unlock`: the pass format, with the origin equal to the terminal origin, a valid 65-byte P-256 point, an integer expiry in the window from item 6 of the contract, and a 32-byte nonce.
   - `approve`: the version 2 approve statement, with the origin equal to the terminal origin, the canonical key in exactly the canonical form (re-marshalled byte for byte), and a valid label.
   - Anything else gets `refused`, and nothing is signed.
2. **The approve sheet.** A native SwiftUI sheet titled *"Approve device “<label>”?"*, showing the matching code large, with **Approve** and **Cancel**.
   - Only **Approve** goes on to Touch ID; Cancel returns `cancelled`.
   - No web content can draw over the sheet or answer it.
3. **Purpose-specific Touch ID text.**
   - `unlock`: "Unlock the lab terminal for 1 hour".
   - `approve`: "Approve device <label>".
   - Version 1 requests keep "Unlock the lab terminal".
   - Pass the reason into the signer: the `DeviceKeySigner` protocol gains a reason parameter.
4. **Signing.** The app signs the version 2 message, computing the hash itself.
5. **Own code.** Settings › Terminal key shows this device's own matching code, computed natively from its Secure Enclave public key in canonical device-key form. If no key exists yet, it shows "No key yet".
6. **Version 1 is unchanged** for `register` and raw `assert`.
7. **Tests:**
   - the exact version 2 message bytes for both purposes;
   - strict parsing (wrong origin, an expired pass, a pass too far ahead, bad keys, extra lines, `\r`, bad labels, unknown keys in the request);
   - the code format;
   - Cancel signs nothing;
   - the reason text per purpose;
   - every existing TerminalKey test still passes.
   - Build and run the tests for an iOS Simulator with `xcodebuild`, on this Mac.

## PBc-go (`terminal/gateway/` only, never `vendor/`)

1. **agentproto.**
   - Add `DeviceKeyMessageV2(purpose, origin, C)` and `EndorseStatementV2(origin, key, label)`.
   - `VerifyOwnerProof` takes the purpose:
     - **pass proofs:** a device key must verify against the version 2 `unlock` message over `SHA-256(pass)`; a passkey verifies as today (WebAuthn assertion with challenge `SHA-256(pass)`);
     - **endorse proofs:** **only** a device key with the version 2 `approve` message over `SHA-256(EndorseStatementV2)`. Passkey endorse proofs and version 1 device-key endorse proofs are refused.
   - `PassAhead` becomes 1 h 2 min.
2. **Hub.**
   - The unlock routes with a pass require the version 2 `unlock` proof for device keys (passkeys as today).
   - Raw-challenge sign-in and step-up **without** a pass keep version 1 `assert`.
   - `POST /api/devices/endorse` builds `EndorseStatementV2` with the target device's **current** label.
     - It accepts only a device-key version 2 `approve` proof from the acting device.
     - A passkey proof gets 403 `{"error":"approve_in_app"}`.
     - The fresh step-up stays.
3. **Stored endorsements.** On load, any endorsement not valid under the new rules (passkey, or a version 1 device-key proof) is **dropped**, not fatal: the hub still starts, and the next save writes the file without it.
   - `labterm admin status` gains `dropped_endorsements=<n>` for that load.
   - Roots and the `endorsed` chain use only valid endorsements.
4. **Agent.** `ownersFrame` adds a key only through a valid version 2 `approve` device-key endorsement by a still-pinned key. Every other endorsement is ignored; it does not make the agent trust nothing.
   - Pinning at the first frame, removal and repin are unchanged.
   - The pass check uses the new `PassAhead` and the version 2 `unlock` rule.
5. **Idle lock on the hub.** The hub drops a session's stored pass when that session has had no `Touch` for 15 minutes (`IdleLock = 15 * time.Minute`). The next agent ticket then gets 403 `owner_unverified` with `expired:true`.
6. **Tests:**
   - exact message and statement bytes, including vectors shared with the iOS and web lanes;
   - purpose separation (an `unlock` signature over an endorse statement is refused, and the other way round);
   - passkey endorse refused, at the hub and at the agent;
   - dropped endorsements on load, with the status count;
   - the 1 h 2 min edges on the hub and the agent;
   - the hub idle lock;
   - existing PB tests updated only where the contract changed.
   - Run `gofmt`, `vet`, `go test ./...`, `-race` on api, device and agent, and both builds.

## PBc-web (`terminal/web/` and `tests/js/terminal-*` only)

1. **In the app**, `unlock` and `endorse` use the version 2 bridge request (`purpose` plus the full statement); never hash before calling the app.
   - Browsers keep passkeys for unlock.
   - **Approve** shows only in the app. In a browser the Devices panel says "Approve from the Lab Ops app" instead of the button.
2. **Endorse** builds `EndorseStatementV2` with the target's label from `/api/devices`. A 403 `approve_in_app` shows the same words.
3. **Pass:** `PASS_LIFETIME` is 1 hour.
4. **Idle lock:** after 15 minutes with no input to any pane and no new tab, drop the pass (the stored session key too) and show "Locked after 15 minutes idle". The next action unlocks with one Touch ID.
5. **Own code:** the "not approved" message and the Devices panel's entry for this device show "This device's code: XXXX-XXXX", from its own `ownerKeys[0]`.
6. **Tests:**
   - the version 2 request shapes;
   - no hashing before the app call;
   - Approve hidden in browsers;
   - the `approve_in_app` message;
   - the 1-hour pass;
   - the idle lock: its timer, its reset on input and on a new tab, and that it drops the pass;
   - the own code;
   - existing PB and PBb tests updated only where the contract changed.

## Rollout (lead, after reviews)

Hub, agents and page deploy together with the new app build, because agents refuse version 1 unlock proofs from the old app.

- The owner installs the new app build.
- The lead backs up `devices.json` before the hub upgrade.

Not in PBc: the native terminal and end-to-end encryption, which are a later step.

## PBc2: only real input resets the idle lock (review 237 F1, lead ruling, 2026-12-10)

**The defect** (review 237 F1, code defect).
- xterm answers status queries (cursor position `ESC[6n`, device attributes `ESC[c`, focus reports) through the same `onData` channel as typing.
- `terminal/web/terminal.mjs` calls `onInput()` for every `onData`, so these automatic replies restart the page's 15-minute idle timer.
- A program, or injected output, that prints a status query at least every 15 minutes keeps the lock from ever firing.
- Reproduction: no user input, yet `onInput` fired twice, for `\x1b[24;1R` and `\x1b[?1;2c`.

**Ruling.**
1. **Page (`terminal/web/` and `tests/js/terminal-*` only).** The idle timer restarts only on real user input:
   - an xterm `onKey` event;
   - a key-bar tap;
   - a paste;
   - an `onBinary` that a key event or paste produced;
   - a new tab.

   An `onData` not caused by a key event or paste in the same turn is still sent to the shell unchanged, but never restarts the idle timer. Typed text that arrives through `onData` (IME, dictation) must still count: tie it to the key, composition or paste event that produced it. Add tests:
   - the review's reproduction (status replies with no key event leave the timer alone);
   - typed keys, the key bar, paste and IME composition each restart it.
2. **Shared vectors (review 237 finding 2).** Add a JS test that loads `terminal/gateway/internal/agentproto/testdata/pbc-vectors.json` and checks the page's statements, hashes, version 2 request contents and matching codes against it.
3. **Hub idle clock (review 237 finding 6).** Unchanged in PBc2. It counts any client activity, including socket reconnects and auto-replies. It goes on `docs/hardening-followups.md`. The page lock is the effective one: without the page's session key, no tab can be signed for an agent.
