# Brief: TH1, the open terminal defects

The owner asked on 2026-12-11 to finish the open items on the hardening list, terminal first. This pass fixes the open **defects** in the terminal (gateway, agent and page). Test gaps and nits come in a later pass. Built by the lead's Claude agents on this Mac (AGENTS.md §1, "Terminal builders"), on the full bar (§9: every new named control is mutated and the mutant killed).

**Base:** `main` at `7a1962e`. **Branch:** `mn/th1` (`.worktrees/lane-hd1`); parallel tasks get their own worktree and are stacked onto `mn/th1` by the lead.

**Out of scope, each waiting on the owner:**
- **LOA-N2** (the Lab Ops app reports a key reset even when the keychain delete failed). It is in the separate app repository.
- **FT2-linux-test** (`internal/term` `TestLeadRunCloseParallelSameGroupLeaderDiesOnHUP` reportedly fails on Linux). Only a one-line note records it. The failing assertion has to be captured on the Bravo before anything is fixed. No production change is made without that evidence.

**Frozen, as always:** ports, binds, routes, Host and key checks, the vendored module, the tailnet-only reach, the passkey sign-in and the kill switch.

## The defects and the settled fixes

### TH1-1 · a frame with a stray closing bracket is accepted (hardening list: older-More)

- **Today:** `agentproto.Decode` rejects trailing data with `d.More()`. `More` reports only on the current array or object, so `{"type":"list"}}` and `{"type":"list"}]` decode as valid frames. Checked by the lead with a test program: `More()` is false after both.
- **Six questions:**
  1. It was there from the first version (950158c, T4).
  2. Decode caps the size, decodes one object with unknown fields refused, checks the type, and uses `More()` as the trailing check.
  3. The intent is "one object" (the doc comment). Every other strict decoder in the gateway uses `Token() == io.EOF` or `Decode(new(any)) == io.EOF`. `More()` was a misreading.
  4. Every agent and hub frame goes through it: the agent (connect.go, stream.go) and the hub (api/agents.go). Peers encode with `json.Marshal`, so a real peer never sends trailing bytes, and either rollout order is safe.
  5. and 6. See the tests below.
- **Fix:** after the decode, require `d.Token()` to return `io.EOF`, the same idiom as `device/state.go`. Apply the same fix to the test helper `decodeStrict` in `internal/agent/hub_test.go`.
- **Same class, found in the investigation:** `api.dispatch` (api.go, the POST body decode) has no trailing-data check at all, so `{"name":"x"}junk` is accepted. The gate already caps the size. Fix it the same way: anything after the object answers 400 `bad_request`.
- **RED:** a `TestDecodeIsStrict` table gains `{"type":"list"}}`, `{"type":"list"}]` and `{"type":"list"} ]`. Each must be refused, and each is accepted today. `{"type":"list"}x` is added as coverage (already refused). Also add a valid frame followed by a newline and spaces, which must still decode. In `internal/api`, a POST with a valid body plus `]` must answer 400 `bad_request`.

### TH1-2 · `repin` does not take effect on a live connection (PB-2)

- **Today:** `labterm-agent repin` deletes `owner.json`. The running agent's `authorize` checks only the keys held in memory, and re-reads the file only when the hub next sends an owners frame. Until then, attach and end are still authorized by the old keys.
- **Six questions:**
  1. PB-go (484a868). This was recorded as review 231 F8.
  2. `ownersBegin` loads the file once per connection, and `ownersFrame` re-reads it. `authorize` and `ownerProves` read memory only.
  3. The reason is not recorded. TestPBRepin sends a frame before asserting, so it never covered this.
  4. Attach and end on the agent (connect.go). Nothing else calls `authorize`.
  5. and 6. See the tests below.
- **Fix:** in `ownerProves`, under the `p.mu` it already holds and before trusting `p.keys` when the state is pinned, re-check `owner.json` with the same loader and the same file checks (mode 0600, regular file, no symlink). One helper does the check and returns one of three results: missing or damaged, the same set, or a different set (compared with TH1-3's `sameOwnerSet`, so build that helper first). `ownersFrame` uses the same helper but keeps today's behaviour exactly: denied only on missing or damaged, and on a different set it carries on and saves `next`, so no existing `ownersFrame` test changes.
  - The file is missing or damaged: move to the denied state with no keys (as `ownersFrame` does), and deny.
  - The file holds a different key set from memory: deny, and keep the memory as it is. Never adopt keys from the file mid-connection, because a hand edit must not widen trust. The next connection pins from the file as today.
  - An unpinned agent stays unpinned. The re-check never pins.
- **RED:** `TestTH1BRepinStopsAuthorizeWithoutFrame`. Pin, authorize true, `Repin(dir)`, no frame, then authorize must be false. Add variants: the file is replaced by a damaged one, the file is chmod 0644, and the file holds a different valid set. Each must deny.

### TH1-3 · a changed owner-key set is saved only if a 32-bit fingerprint differs (PB-3)

- **Today:** `ownersFrame` skips the save and the swap when `Fingerprint(next) == Fingerprint(p.keys)`. The fingerprint is the count plus the first 4 bytes of a hash. Two different sets that share it keep the old set, including a removed key.
- **Six questions:**
  1. PB-go. Recorded as review 231 F9.
  2. See Today.
  3. It looks like a shortcut. The fingerprint was built for the hello status field.
  4. Only this comparison and the hello status use `Fingerprint`.
  5. and 6. See the tests below.
- **Fix:** compare the exact sets. Use one helper, `sameOwnerSet(a, b []agentproto.OwnerKey) bool`: same size, and every canonical key of one is in the other. Order is ignored, and nil equals empty. `checkKeys` already refuses duplicates. `Fingerprint` stays as it is for the hello status.
- **RED:** a real collision in `ownersFrame`. The fingerprint starts with the count, so the two sets must be the same size. Construction:
  - A is a device key whose private key the test holds.
  - B and C are passkey-kind keys over one public key. Their credential ids are 16-byte counters, which `Canonical` accepts at any length from 16 to 1023 bytes.
  - Grind until `Fingerprint({A,B}) == Fingerprint({A,C})` with B and C different. That takes about 82,000 candidates, well under a second. Cap it at 1,000,000 candidates and fail loudly if none is found.
  - Pin {A,B}. Then send a frame listing {A,C} with an `EndorseStatementV2` for C signed by A.
  - Assert that the saved file and the keys in memory hold C and not B. Today B stays.

### TH1-4 · the owner-keys message has no size limit (PB-1)

- **Today:** the hub sends every live device's owner keys and endorsements to each agent in one frame, with no size check. Agents refuse frames over `agentproto.MaxFrame` (64 KiB). An oversize frame therefore closes the link right after `ready`. The agent reconnects about every second and never gets an update. With ordinary passkeys, about six fully used devices are enough, and long credential ids need fewer.
- **Six questions:**
  1. PB-go. Already measured at 91,582 bytes in a probe (review 231 F6).
  2. `StartOwners` encodes and sends whenever the bytes change.
  3. The cap was deferred: it needed a decision (hardening list).
  4. Agents (pinning and approvals), and everything that adds a live device or an owner key: the endorse, add-passkey, enrol-finish and pairing-finish routes, and the registry's AddDeviceKey and FinishPairingKey methods.
  5. and 6. See the tests below.
- **Fix, two layers:**
  - **A, never send it, but keep removals flowing.** In `Link.StartOwners`, when the encoded frame exceeds `agentproto.MaxFrame`, send the same frame with no endorsements (keys only) if that fits. Removals and revokes still reach the agents; only additions wait. If even the keys-only frame is over the limit, send nothing and keep the link open. No new logging (the agents registry has none, and B keeps every route from reaching this state). Track the last refused bytes separately from `last`, so the choice is made once per change.
  - **B, refuse the growth.** The registry refuses any change that would make the encoded owners frame exceed `MaxFrame - 4096`, with the new error `device: owners limit`. The margin covers the frame wrapper and the type field. Measure the full encoded `owners()` result with the tentative device, key or endorsement in place, under the registry lock, not as a byte delta.
    - **Where the check goes:** after the proof, verification and duplicate checks, and before any lasting change: `s.token`, `Sessions.Create`, `usedIDs` and `Sessions.Rotate` in pairing finish and enrol finish, and before the add in Endorse, AddPasskey, AddDeviceKey and FinishPairingKey.
    - **A refused change** leaves devices, `usedIDs`, sessions and the saved bytes exactly as they were. As with any failed attempt, the grant and challenges are already spent.
    - `registryError` maps `device: owners limit` to 409 `limit`, which the page already shows as a limit.
  - A state already over the limit at load still loads. A is what protects it, and a revoke shrinks it.
  - **No new device-count or id-size caps.** The frame size is the one limit that matters.
- **RED:**
  - In `internal/agents`, `StartOwners` with a source over the limit whose keys alone fit sends the keys-only frame and does not close the link. One whose keys alone do not fit sends nothing and does not close the link. Both fail today.
  - In `internal/agents`, from an over-limit state, revoking one device makes the link send a frame without that device's keys.
  - In `internal/device`, an Endorse that would cross the limit returns `device: owners limit`, the state is unchanged, and the encoded frame stays within the limit. The same holds for AddPasskey, AddDeviceKey, FinishPairingKey, pairing finish and enrol finish. The pairing and enrol cases also assert no new session and no new `usedIds` entry.
  - Boundary cases: a frame exactly at the limit is accepted, and one byte over is refused.

### TH1-5 · approving a device writes no audit event (PB-6)

- **Today:** `Registry.Endorse` records nothing. The PB lane was not allowed to touch `internal/audit`.
- **Fix:** add the kind `DeviceEndorsed`, appended after `AuditSuppressed`, and its word `device_endorsed`, appended to the kind words. Existing numbers never shift.
  - Endorse records it the way Revoke does (`recordSaved`). The session tag is the acting session and the device tag is the target device.
  - A saved change gets no reason. A change that took effect but was not saved gets `not_saved`. A refused call records nothing.
  - Never logged: keys, proofs, signatures, labels or raw ids.
- **RED:**
  - In the audit package, `DeviceEndorsed == AuditSuppressed+1`, and it logs `device_endorsed`.
  - In the device package, a successful Endorse writes exactly one line with that kind, and with no key, proof or label text.
  - A not-saved Endorse logs `not_saved`.
  - A refused Endorse (passkey proof, limit, bad signature) logs nothing.

### TH1-6 · the saved devices file accepts nulls the writer never writes (PB-8, PB-15)

- **Today:** `decodeStrict` checks for null only at the top level and in the version-2 device fields. Version 1 accepts `devices: null`, a missing `killed` or `usedIds`, and null or missing device fields. A null `revoked` would un-revoke a device. Neither version checks inside passkeys: a null `signCount` loads as 0, which turns off the replay counter check. A null endorsement label or proof is dropped instead of refused.
- **Six questions:**
  1. The probes added in PBb F2 stopped at those fields.
  2. See Today.
  3. The file header says a damaged file never half-loads. No reason was found for stopping where it did.
  4. Only the load at start.
  5. See the tests below.
  6. The file has one writer, the registry's save. Both versions of `encodeState` (v1 from abab940 to 977edfb, v2 from 484a868 on) write every checked field non-null: every slice is non-nil, there is no `omitempty` on these fields, and there are no pointers. **One exception, found in review:** builds 484a868 and 4bef9fb wrote endorsements as `{key, by, proof}`, with no `label` (it arrived in f5be622). So a missing label is a real old file, not damage.
- **Fix:** one shape helper used by both versions.
  - **Version 1:** `killed`, `usedIds` and `devices` must be present and not null. Each device must have its seven fields present and not null.
  - **Both versions:** each passkey must have `id`, `publicKey`, `signCount`, `backupEligible` and `backedUp` present and not null.
  - **Version 2:** each endorsement must have `key`, `by` and `proof` present and not null. A missing `label` is allowed: such an endorsement is dropped and counted (PBc), as it never matches the device's label. An explicit `"label": null` is refused. The nested `key` and `by` must have `kind` and `publicKey`, and `proof` must have `kind`.
  - Fields that `omitempty` legitimately leaves out stay optional (credential id, and the proof's optional parts).
  - A well-formed endorsement with a bad proof is still dropped, not refused (PBc).
- **RED:** `TestTH1CStateRefusesNullInside`, with the cases that load today: v1 `devices` null or missing; v1 `killed` or `usedIds` missing; v1 device fields null or missing; passkey `signCount`, `backupEligible` or `backedUp` null or missing; endorsement `label` null, `proof` null or missing; and `proof.kind` missing. Each must be refused. A missing `label` must load with the endorsement dropped and counted (`TestTH1HMissingEndorsementLabelIsDroppedNotFatal`).
- **Coverage, already refused today:** passkey `id` or `publicKey` null or missing, and endorsement `key` or `by` null or missing, or missing their nested `kind` or `publicKey`.
- The existing good v1 and v2 files must still load, including a v1 file with zero devices.
- **Go-live note:** a refused file stops the gateway. The deploy keeps the old build beside the new one, and the lead checks that the service is active right after the restart. If it is not, the lead restores the old build at once.

### TH1-7 · ending a shell goes by name only (EA-1)

- **Today:** the page's End button sends only the shell name. The gateway (local) and the agent (remote) kill the first shell with that name. Names are reused (the lowest free name), so a stale picker can end a newer shell. Tickets already carry the shell id and refuse a mismatch. End does not.
- **Fix:** carry the id end to end, the way tickets do.
  - **Page:** `api.endShell(name, machine, id)` adds `id` to the body only when it is set, so the existing exact-body tests keep their assertions. The picker rows pass `shell.id`, through `endShell(key, id)`.
  - **Hub:** an id that is present but fails `shells.ValidID` answers 400 `bad_request`. On the remote route that check comes before `ownerAuth`, as on the ticket route. Locally it calls `Shells.End(ctx, name, id)`. Remotely it calls `EndAs(ctx, machine, name, id, owner)`, which itself refuses an invalid id with `ErrBadRequest` and puts a valid one in the end frame as `shellId`. `Registry.End(ctx, machine, name)` stays as a wrapper that passes an empty id.
  - **Call sites to update:** `Manager.End` is called from `api.go` and the agent's `connect.go`, and from tests in `internal/shells`. `EndAs` is called from `api/agents.go` and from tests in `internal/agents`.
  - **Manager.End:** when the id is not empty, the shell's id must match, checked under the same lock as the kill. A mismatch is `ErrNotFound` (404 `not_found`), and the other shell survives.
  - **Agent:** the end case allows `ShellID` in its strict field check, refuses an invalid one, and passes it on.
  - **An empty id keeps today's name-only behaviour**, for an old cached page. The owner's tab signature still covers only the name. The id check is an extra refusal, not a change to who may end a shell.
  - **Page on 404 `not_found` for an end:** do not detach, show "Shell changed" with the page's existing `message`, and refresh the picker.
- **Rollout order:** agents before the hub. A new hub that sends `shellId` to an old agent gets `bad_request` from the old agent's strict check. That is safe, but the end would fail. Before the hub goes live, the lead confirms that every enrolled machine runs the new agent. A machine that is asleep then answers End with `bad_request` until it is upgraded. That is recorded, not blocking.
- **RED:**
  - Go, `internal/api`: create shell A, end it, create a new shell with the same name (id B), then end with A's id. Expect 404 `not_found`, and shell B must still be listed.
  - Go, the agent: an end frame with `shellId` is accepted, and a mismatched id leaves the shell alive.
  - Go, the hub: `EndAs` puts `ShellID` in the frame.
  - JS: `endShell` posts the id, and an end that gets 404 refreshes the picker and does not detach.

### TH1-8 · output is acknowledged before the terminal has drawn it (EA-2)

- **Today:** the page acknowledges each output frame as it arrives, before xterm has processed it. The hub's 256 KiB window therefore limits only what is in flight, not xterm's queue. Past xterm's limit (50 MB pending), `term.write` throws inside the socket handler and the output is lost without a word.
- **Fix, page only. The wire stays the same.** The lead chose a bounded lead rather than a strict ack-after-draw, to keep FT2b's rule that a background tab never stalls on ordinary output (xterm drains only on timers, which hidden tabs throttle):
  - Each socket counts `received` and `processed`. `processed` grows when xterm's write callback runs: `onData(bytes, done)` is passed through `pane.output(data, done)` to `term.write(data, cb)`, and `done` runs before the disposed check.
  - The ack is `min(received, processed + 4 MiB)`. It stays cumulative and never decreases, and it never exceeds what was received. xterm's queue therefore stays far below its 50 MB discard limit, while a hidden tab keeps receiving up to 4 MiB ahead before the hub's window holds the rest.
  - The 64 KiB and 100 ms rules apply to the ackable count.
  - `done` runs at most once per frame (a once-guard). A missing pane, the default `onData` and a `pane.output` with no `done` all complete the frame at once.
  - A throwing `onData` completes the frame at once, so the window never stalls, and sets the pane state to "Output lost" through `onState`.
  - The ack timer and the counters live per socket, in the `start()` closure, so a callback from an old socket can neither ack, schedule nor cancel on the new socket.
  - Rewrite the FT2b header comment in `socket.mjs` to describe the bounded rule.
- **Liveness (checked in plan review):** slower acks make the hub's heartbeat more lenient, not stricter. The browser answers pings itself, and `PingQueued` extends to the allowance while output is unacked.
- **RED, in a new `tests/js/terminal-th1-web.test.mjs`:**
  - With `done` held, 4 MiB plus 192 KiB arrives. The acks stop at 4 MiB. When `done` runs for the first frames, the ack moves forward by what was processed.
  - `done` called twice for one frame acks it once.
  - An old socket's `done` that fires after a reconnect does not ack on, or schedule a timer for, the new socket, and under 64 KiB on the new socket is still acked within 100 ms.
  - A throwing `onData` still acks, and the pane state reads "Output lost".
- **Existing tests:** the ft2b, ft2e and pane harnesses that assert acks call `done` (or use the default), and keep their assertions. With a held `done` and less than 4 MiB pending, every existing ack test is unchanged, including "timers held back".
- **Manual check (C3, the owner's):** heavy output in a hidden desktop tab, then show it again: the tab catches up, nothing is lost, and the connection does not close.

## Order and lanes

- **Lane A** (`mn/th1`, sequential, because these tasks share `api.go` and `owners.go`): TH1-1, then TH1-4 with TH1-5. TH1-7 was built in its own worktree on top of TH1-1, and TH1-8 in another (page only); both were stacked onto `mn/th1`.
- **Lane B** (its own worktree): TH1-2 and TH1-3. These touch only `internal/agent/owner.go` and its tests.
- **Lane C** (its own worktree): TH1-6. This touches only `internal/device/state.go` and its tests.
- New test files, test functions and helpers carry a lane prefix (`th1a`, `th1b`, `th1c`; `TestTH1A…`, `TestTH1B…`, `TestTH1C…`), so the lanes cannot clash when stacked. Names already written above follow this rule when built.
- The lead commits each task, then stacks B and C onto A in that order, runs `go vet` on each package, and reruns everything on the result.

## Verification (each task, then once on the stacked result)

- **Go,** from `terminal/gateway` with the §5 environment under `.tmp/<lane>`: the task's packages while working. On the result: `go vet ./...`, `go test ./...` (`term` takes about 7 minutes), `go test -race` on agent, agents, device, api and shells, and the linux/amd64 and darwin/arm64 builds of `labterm` and `labterm-agent`.
- **JS:** `node --test --test-timeout=120000 tests/js/`.
- **Mutants:** every new named control is mutated and the mutant killed: the trailing check, the re-check in authorize, the exact-set compare, the send guard, the growth refusal and its margin, the audit record, each shape check and the id match. Concurrency mutants run 10 times.

## Rollout (the lead's, after review and the owner's go)

1. The agents first, with `upgrade-agent.sh`, one machine at a time.
2. Then the hub, with `deploy-labterm.sh`, which keeps the old build.
3. Check the service is active and that a tab opens on each machine.
4. Rollback: the `.bak` copies that both scripts keep.

## Review record

- **Plan review** (two independent reviewers, correctness and security): the rulings are folded into the items above (the keys-only fallback, the check placement, the bounded ack, the id check before `ownerAuth`, the lane prefixes).
- **Full review of 922c3bd** (four reviewers, each finding confirmed by a second): one code defect, the missing-label refusal in TH1-6, fixed test-first. Six surviving mutants were closed with tests: the owners send guard's two boundaries and its refused-bytes reset, and `ownersFrame` with a differing `owner.json`, on both the changed and the unchanged path. The page's `done` wiring was also mutant-tested. Minor items: the missing-pane branch, an over-limit saved state, and a replaced socket's pending ack timer (now cancelled in `start()`).
- **Final review of the fixes** (922c3bd..a0417e7): no code defect. This brief was brought in line with the label rule.
