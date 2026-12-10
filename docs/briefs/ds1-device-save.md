# DS1: device changes that are not saved must say so (terminal gateway; security bar; agy security review)

Owner decision, 2026-12-10: the external source audit's "swallowed device-save error" is fixed now, in the confirmed order (after CX3, before the deployment compatibility view). Built by the lead's own Claude agents under the terminal rule ("you build it here with your own agents").

## What happens today

`internal/device/state.go` `persist` is deferred in every borrow that changes durable state. It calls `config.Save` (in `cmd/labterm/main.go`, `saveState`: an atomic 0600 write of `devices.json`) and, when the save fails, keeps the change in memory, returns nothing and retries on the next borrow that changes state. Callers never learn the save failed:

- `Registry.Revoke` returns nil, the API answers 204 and the page shows the device gone;
- `Registry.Kill` has no result and the admin socket answers `ok`;
- `Registry.Reset` returns nil and the admin socket answers `ok`.

In memory these are already in the safe (restrictive) state, but a restart reloads the last saved file and silently undoes them: a revoked device works again, the kill switch is off again, the reset devices are back. Pairing, passkey and device-key additions that fail to save vanish at a restart, which is the safe direction.

## Pass DS1

Files: `terminal/gateway/internal/device/{state,registry}.go` (and `pairing.go`, `signin.go` only if the persist signature reaches them), `terminal/gateway/internal/admin/admin.go`, `terminal/gateway/internal/api/api.go`, `terminal/gateway/cmd/labterm/main.go` (status line only), `terminal/web/app.mjs`, and their tests. No route, port, bind, Host or key change; no new dependency.

1. **`persist` reports.** It returns an error when `config.Save` fails (nil when nothing changed or the save succeeded). It still keeps the in-memory change and still retries on the next changing borrow. The registry remembers that durable state is unsaved until a save succeeds.
2. **Restrictive changes are kept in memory and reported.** `Revoke`, `Kill` and `Reset` keep their in-memory effect exactly as today (sessions revoked or killed, devices cleared) and return `device.ErrNotSaved` (a new sentinel, `errors.Is`-testable) when the save failed. `Kill` gains an error result. The audit event is still recorded (the change took effect), with reason `not_saved` when the save failed.
3. **Callers say so.**
   - API `/api/devices/revoke`: `ErrNotSaved` answers 500 with `{"error":"not_saved"}` (via `registryError`); every other result is unchanged.
   - Admin socket `kill` and `reset`: answer `error not_saved` instead of `ok`; other errors unchanged.
   - Admin `status` adds `unsaved=1` while durable state is unsaved (nothing else about status changes).
   - Page (`terminal/web/app.mjs`, the devices panel): on `not_saved` after Revoke, show "Revoked for now, but not saved: a restart could bring this device back. Check the gateway's disk." and refresh the list (the device is revoked in memory). No other page change.
4. **Retry.** Besides the next changing borrow, any borrow that reads the registry while it is unsaved tries the save again (bounded: at most once per 10 seconds, using the registry's clock), so an unsaved revoke or kill is written as soon as the disk recovers, without waiting for another change.
5. **Permissive changes** (`ClearKill`, pairing, `AddPasskey`, `AddDeviceKey`, sign-in counters) keep today's behaviour (kept in memory, retried), but `ClearKill` reports `ErrNotSaved` the same way (admin `clear-kill` answers `error not_saved`), because a restart would bring the kill back and the owner should know.

Failing tests first (Go, standard library only, with a fake `Save` that fails on demand): Revoke, Kill, Reset and ClearKill return `ErrNotSaved` when the save fails and nil when it succeeds; the in-memory effect is identical in both cases; a later successful save clears `unsaved` and stops the error; the read-time retry runs at most once per 10 s; the API maps `not_saved` to 500 and leaves 204 for a saved revoke; the admin socket answers `error not_saved` for kill, reset and clear-kill and `ok` when saved; status shows `unsaved=1` only while unsaved; the audit event carries `not_saved`; `saveState` errors propagate (a read-only folder in a `t.TempDir()`); the page shows the not-saved message (JS test with the existing fake API). Mutants of every named control (the error return, the sentinel, the API and admin mappings, the retry interval, the unsaved flag) must die.

Verify (AGENTS.md section 5, Go rules): from `terminal/gateway/`, `go vet ./...` and `go test ./...` with GOTOOLCHAIN=local, CGO_ENABLED=0, -mod=vendor, GOPROXY=off, GOTELEMETRY=off and every Go cache under `.tmp/<lane>`; `go test -race -count=5 ./internal/device/...`; build linux/amd64 and darwin/arm64; `node --test --test-timeout=120000 tests/js/` for the page test.

Deploy (the lead's): the gateway on the Delta, then a real sign-in and a shell in the app (terminal deploy rule), then `status` shows no `unsaved`.
