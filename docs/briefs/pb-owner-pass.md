# PB: terminal agents verify the owner (Phase B, D56(b); security bar; agy security review)

Owner decisions:
- 2026-12-06 D56(b): "The agent verifies the owner's passkey or device-key assertion end to end, so a compromised server cannot open shells."
- 2026-12-08, Phase A accepted "a fully compromised hub could open shells on agent machines" until Phase B.
- 2026-12-08, unlock style: "only one touch id gives me access to my terminals in the app not one per tab".
- 2026-12-10, how agents learn the owner's keys: **pin at upgrade**. Each agent pins the owner's current device keys from the hub the first time it runs Phase B; afterwards a new device is accepted only when a device the agent already trusts endorses it.

Built by the lead's own Claude agents under the terminal rule (AGENTS.md section 1). Two lanes share the protocol below and change nothing in it: **PB-go** (`terminal/gateway/`) and **PB-web** (`terminal/web/` and `tests/js/terminal-*`).

## What it guarantees, and what it does not

- **Guarantees:** a compromised hub cannot attach to or end a shell on an agent machine unless the owner has unlocked a paired device with Touch ID or a passkey within the pass lifetime and that device's page is open. The hub can no longer open shells while the owner is away or locked. A compromised hub cannot add its own key to the agents. It can drop or refuse keys, which only denies service.
- **Does not guarantee:** the page itself is served by the hub. A hub that serves malicious page code could, while the owner is unlocked with the page open, ask the page's session key to sign attaches. This is the accepted limit of D56(b) with a hub-served page. The hub's own shells (on the hub machine) are outside Phase B.

## The protocol (fixed; both lanes implement it exactly)

### Owner keys and proofs

- **An owner key** is one of:
  - `{"kind":"devicekey","publicKey":<b64url 65-byte P-256 point>}`, the Lab Ops app's Secure Enclave key, exactly as the hub stores it;
  - `{"kind":"passkey","credentialId":<b64url>,"publicKey":<b64url 65-byte P-256 point>}`, a WebAuthn passkey, ES256 only.
- **A statement** `S` is a UTF-8 string from the list below. Its challenge is `C = SHA-256(S)`.
- **An owner proof** of `S` is one of:
  - devicekey: `{"kind":"devicekey","publicKey","signature"}`. `signature` is ASN.1 DER ECDSA P-256/SHA-256 over today's device-key message `lab-term-devicekey-v1\nassert\n<origin>\n<b64url C>`, the exact bytes `registry.go` builds. The app signs it unchanged: the page passes `C` as the challenge.
  - passkey: `{"kind":"passkey","credentialId","clientDataJSON","authenticatorData","signature"}`. A WebAuthn assertion whose challenge is `C`, verified with `internal/webauthn`'s `VerifyAssertion` rules: type `webauthn.get`, the hub's origin, rpIdHash of the hub's host, UP and UV set. No sign-counter check at the agent.
- `<origin>` is the hub origin the agent enrolled with, for example `https://<hub>:8443`. The agent derives the RP ID from its host.

### Statements

- **Pass:** `lab-term-pass-v1\n<origin>\n<b64url 65-byte session public key>\n<expires, unix ms>\n<hub nonce, b64url>`.
- **Endorse:** `lab-term-endorse-v1\n<origin>\n<owner key as canonical JSON: keys in the order shown above, no spaces>`.
- **Tab** (signed by the session key, not an owner key): `lab-term-tab-v1\n<origin>\n<attach|end>\n<machine>\n<shell name>\n<b64url 16-byte nonce>\n<unix ms>`. The signature is ECDSA P-256/SHA-256 in raw `r||s` (64 bytes, as WebCrypto produces).

### Hub side (PB-go)

1. **Every unlock mints a pass in the same ceremony.**
   - `/api/signin/key`, `/api/signin/passkey`, `/api/stepup/key` and `/api/stepup/finish` accept an optional `pass` (the statement string).
   - When it is present, the signed challenge must equal `SHA-256(pass)`, and the pass's nonce field must equal the challenge the hub issued for this ceremony. The issued challenge stays single-use and expires as today.
   - When it is absent, today's behaviour is unchanged.
   - On success the hub keeps `{pass, proof}` with that session (memory only), replacing any older one.
   - The hub refuses a pass:
     - whose origin is not its own origin;
     - whose expiry is not in the future, or is more than 12 hours and 2 minutes ahead;
     - whose session public key is not a valid P-256 point.
2. **Ticket and end carry a tab signature.**
   - `POST /api/ticket` and `POST /api/shells/end` for a `machine` other than the hub accept `{tab: {nonce, ts, signature}}`.
   - The hub binds the tab, with the session's pass and proof, to the ticket or end request, and forwards them to the agent.
   - With no pass for the session, or no tab for an agent machine, the hub answers 403 `{"error":"owner_unverified"}`.
   - The hub's own shells are unchanged.
3. **The agent protocol** (`internal/agentproto`):
   - `Frame` gains `Pass` (string), `Proof` (an owner-proof object), `Tab` (`{nonce, ts, signature}`) and `Owners` (an owners object).
   - `attach` and `end` frames from the hub must carry `Pass`, `Proof` and `Tab`.
   - A new hub-to-agent frame type `owners`: `{type:"owners", owners:{keys:[owner key…], endorsements:[{key, by, proof}…]}}`. `by` is the endorsing owner key and `proof` is its owner proof of the Endorse statement for `key`. The hub sends it after `ready` and again whenever its device list or endorsements change.
   - Decoding stays strict: unknown fields and wrong types are refused, and the size cap applies.
4. **Endorsements and devices (hub).**
   - New authenticated route `POST /api/devices/endorse {target, proof}` (session plus fresh step-up). The hub checks `proof` against the acting device's own key for the Endorse statement of the target's owner key, then stores `{key, by, proof}` in `devices.json` beside the device (atomic, strict, migrated from the current format). The owner approved this route in this brief, under the terminal-routes exception.
   - Revoking a device or a reset removes its key from the next `owners` frame.
   - `/api/devices` adds `"endorsed": true|false` per device, true when an endorsement chain from any other live device exists.

### Agent side (PB-go)

5. **Pinning** (`owner.json` in the agent state folder: 0600, atomic, never through a symlink, strict decode):
   - With no `owner.json`, the first `owners` frame after `ready` is pinned as-is. That is the pin at upgrade or enrollment.
   - After that, a key from the hub is added only when an endorsement in the frame is by an already-pinned key and its proof verifies.
   - A pinned key missing from the hub's frame is removed. Removing is safe, since it only denies.
   - An empty pinned set never re-pins from the hub.
   - New local command `labterm-agent repin` (run on the machine by its user) deletes `owner.json`, so the next connection pins again.
6. **Checks on `attach` and `end`.** The agent answers `{error:"unauthorized"}` unless all of these hold:
   - the proof verifies for the pass against a pinned key;
   - the pass origin is the enrolled origin, and its expiry is in the future and at most 12 h 2 min ahead (agent clock);
   - the tab signature verifies with the pass's session key, and the tab's purpose, machine and shell name equal the frame's;
   - `|now − ts| ≤ 120 s`;
   - the tab nonce has not been seen in the last 5 minutes (bounded cache of 4096; when full, refuse rather than evict an unexpired nonce).

   `list` and `create` stay unsigned: they give no access to a shell. The hub maps `unauthorized` to 403 `{"error":"owner_unverified"}`.
7. **Status.** `labterm admin agents` adds `owner=<n keys, 8-hex fingerprint of the sorted pinned set>` per agent, reported by the agent in its `hello` frame as a new optional field.

### Page (PB-web)

8. **Session key and pass.**
   - At every sign-in and unlock ceremony the page makes a WebCrypto ECDSA P-256 key pair with `extractable: false`.
   - It builds the pass (expiry now + 12 h; nonce = the hub's challenge) and sends the pass's `C` as the ceremony's challenge: to the app bridge (`appSign('assert', C)`) or to `navigator.credentials.get`. It sends `pass` with the finish request.
   - It keeps the key pair and pass in IndexedDB for this origin, so a reload keeps them until expiry.
   - It deletes them on lock, sign-out, a `key_reset`, an `owner_unverified` that names an expired pass, and at expiry.
9. **Tabs.** Every ticket and end request for an agent machine signs a tab statement with the session key, with a fresh 16-byte nonce and `Date.now()`. With no usable pass, the page runs the unlock flow first: one Touch ID, which mints a pass.
10. **Owner-unverified and endorsement.**
    - `owner_unverified` on a machine shows: "This device isn't approved for your machines yet. Approve it from another device: Devices → Approve."
    - The Devices panel shows "Not approved for machines" on unendorsed devices other than this one, with an "Approve" button. Approve is one Touch ID: an owner proof of the Endorse statement by this device's own key, sent to `/api/devices/endorse`.

## Rollout (the lead's, after review)

Hub first, then each agent. Each agent pins at its first Phase B connection. Then the owner opens a tab on each machine from the paired iPhone (or the Mac). Any device not in the pinned set needs an Approve from a pinned device.

## Tests (failing first; every named control mutated and killed)

**PB-go**
- **Statements and proofs:** byte-exact statement construction; owner proofs for both kinds; every field check in items 1, 6 and the endorse route; replay of a used nonce; expiry bounds, both sides.
- **Pinning:** pin on first frame only; endorsement accepted only from a pinned key; unknown endorser refused; removal; an empty set never re-pins; `repin`.
- **Strict decoding:** of the new frame fields.
- **Statuses:** 403 `owner_unverified` mapping; the hub's own shells unaffected.
- **Persistence:** `devices.json` migration and strictness.
- **Builds:** `go vet`, `go test ./...`, `-race` on agent, agents, device and api, and both builds.

**PB-web** (with the existing fake API and a fake bridge)
- the pass bytes and `C`;
- the challenge sent to the bridge or WebAuthn;
- IndexedDB keep and delete;
- tab signing for attach and end;
- unlock first when there is no pass;
- the not-approved message;
- the Approve flow;
- `node --test`.

Never touch the live gateway or agents. Fixtures are invented; no real keys.

## Lead rulings after PB-go's first stop (2026-12-10; both lanes build to these)

- **Q1, finish requests with a pass:** option (a). `challenge` stays the issued challenge. The hub requires `pass` nonce == `challenge`, consumes it through today's single-use take, and verifies the proof over `SHA-256(pass)`. Only this form is accepted.
- **Q2, endorsing:**
  - `/api/devices` adds `"ownerKeys":[owner key…]` per live device, in canonical form.
  - The request stays `{target, proof}`. The hub accepts the proof if one of the acting device's own keys verifies it for the Endorse statement of any one of the target's keys (at most 6 tries), and stores `{key, by, proof}`.
  - The page endorses `ownerKeys[0]`.
- **Q3, "endorsed":** the v1→v2 `devices.json` migration marks every device present at migration as a root. `endorsed` is true for a root, or for a device with an endorsement by a key of another live device that is itself endorsed. This drives the UI only.
- **Q4, expired pass:** when the session's pass has expired on the hub clock, the hub drops it and answers 403 `{"error":"owner_unverified","expired":true}`; otherwise the reply is plain `{"error":"owner_unverified"}`. The page deletes its stored pass and key only on `expired:true`, plus lock, sign-out, `key_reset` and its own expiry check.
- **Builder choices 1–12** (PB-go's report): confirmed as written.
  - One addition to choice 4: the hub never sends an empty `owners` frame to an agent that has no `owner.json`. It waits until at least one device exists, so a fresh agent never pins an empty set by accident.
  - The rest stand as written: the `owner` hello field `<n>:<8 hex>`; `repin [--state-dir DIR]`; proofs implemented once in `agentproto` and shared; `devices.json` version 2 with the strict decode kept.

## PBb: review 231 fixes (lead, 2026-12-10)

Review 231 failed PB on two code defects. One fix pass, two lanes with disjoint files, on branch `t5/pbb` (base `t5/pb`). TDD as always: each item starts with a test that fails against the current code.

**PBb-go** (`terminal/gateway/` only, never `vendor/`)
1. **F1, an agent refusal must reach the page.**
   - Today, when `OpenStreamAs` in `agentSocket` (`internal/api/agents.go`) returns `agents.ErrUnauthorized`, the hub answers HTTP 403 before the WebSocket upgrade. Browsers cannot read that status, so the page retries forever.
   - The fix: for `ErrUnauthorized` only, the hub completes the upgrade, then closes the socket with close code **4403** and reason **`owner_unverified`**. It uses the same accept options (origin check, limits) the bridge uses for any other `/ws`. Nothing else is sent, and nothing reaches the agent.
   - Every other `/ws` error keeps today's HTTP status. `POST /api/shells/end` is unchanged.
   - Test: a real agent plus the hub, with an unendorsed but unlocked device. The `/ws` upgrade succeeds, then the socket closes with 4403 `owner_unverified`.
2. **F2, no `null` in `devices.json` version 2.**
   - `decodeState` must refuse JSON `null` for every field that version 2 always writes: top-level `killed`, `usedIds` and `devices`, and every per-device field, including `root` and `endorsements`.
   - Use a table-driven test, one case per field.
   - Version 1 files: also refuse `null` for `killed` and `usedIds` if they are accepted today, with a test first.
3. **F7, Approve status on a fresh hub.** A device enrolled into a registry that has no devices at all becomes a root. `labterm admin reset` followed by enrolment is covered by the same rule. No other device ever becomes a root by enrolment.
4. **Test gaps, tests only, no production change:**
   - **F3:** a passkey endorsement proof that carries a `publicKey` is refused by `Registry.Endorse`.
   - **F4:** for `SignInWithPasskeyPassFrom`, `StepUpPass` and `DeviceKeyStepUpPass`, a refused pass still burns the issued challenge, as `TestPBSignInWithKeyAndPass` already shows for the key sign-in.
   - **F5:** `owner.json` must be a regular file with mode exactly 0600. A 0600 FIFO, a directory, or a file with setuid or sticky bits is refused.
   - Each of these tests must kill the reviewer's mutant: M25, M32c, M32h, M32i and M26 in review 231.
- **Verify:** `gofmt -l`, `go vet ./...`, `go test -count=1 ./...`, `-race` on api, device and agent, and both builds. Give Go clean absolute temp paths (no `..`): `cmd/labterm` `TestStateDirSymlinkWithTrailingSlash` compares cleaned paths with the temp root and fails if that root contains `..`.

**PBb-web** (`terminal/web/` and `tests/js/terminal-*` only)
1. **F1, page side.** In `Connection` (`terminal/web/socket.mjs`), a close event with code 4403 stops the connection with no retry and reports `{code: 'owner_unverified'}` through `onError`. The app then shows the not-approved words already used for the HTTP case. Any other close code keeps today's retry.
   - Test with a fake socket that closes with `{code: 4403, reason: 'owner_unverified'}`: one ticket, no retry, and the not-approved message shown.
   - Test that a close with code 1006 still retries.
2. **F10, test gaps, tests only:** `field()` refuses `\r`, and `millis()` refuses a negative value. Each test must kill the reviewer's M46 and M47.
- **Verify:** `node --test --test-timeout=120000 tests/js/`.

Not in PBb; these go on `docs/hardening-followups.md`:
- F6, the owners frame size cap;
- F8, repin mid-connection;
- F9, the fingerprint comparison;
- F11, the Approve prompts and the panel guard;
- F12, the accepted ceremony limit.
