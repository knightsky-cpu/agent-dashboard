# T4 · Terminal agents, Phase A (use first, harden later)

Owner, 2026-12-08: "small terminal agent on each machine is already approved"; "use first harden later is approved"; "dont build the ssh fallback yet. if the pty doesnt work with the terminal agents then we will decide a fallback alternative".

## What Phase A is

Each lab machine runs `labterm-agent`. It dials out to the gateway on the hub over the tailnet (wss on the hub's terminal origin), proves who it is with its own key, and runs that machine's `lab-term-*` tmux shells in a PTY when the hub asks. The page's **+** picker lists every connected machine; a tab is one machine's shell, coloured by machine. The owner's Touch ID session on the hub authorizes everything, exactly as for the hub's own shells.

**Accepted for Phase A (owner, 2026-12-08):** a fully compromised hub could open shells on agent machines. **Phase B** (a later hardening pass) closes it with D56(b): each agent verifies the owner's own passkey or device-key assertion end to end. Keep Phase A's protocol open to that: the attach request will later carry an owner assertion the agent checks.

Never in Phase A: the SSH fallback (D31) and any listening port on an agent machine. The agent only dials out.

## The protocol (`internal/agentproto`, written by the lead; both lanes use it, neither changes it)

- **Agent key:** ECDSA P-256, made on first run, private key in the agent's state folder (0700 folder, 0600 file, never through a symlink); the public key is the 65-byte uncompressed point.
- **Signed messages** (SHA-256, ASN.1 DER signature), built only by `agentproto.Message`:
  `lab-term-agent-v1\n<purpose>\n<hub origin>\n<machine>\n<base64url challenge>[\n<stream id>]`, purpose `enroll`, `connect` or `stream`.
- **Enrollment** (once per machine, approved by the owner per machine, D57): on the hub, `labterm admin agent-code` prints a one-time code (8 digits, 10 minutes, 5 attempts, one at a time). On the machine, `labterm-agent enroll --hub https://<hub>:8443 --machine <Name>` reads the code from the terminal (never argv), then `POST /agent/enroll {code, machine, publicKey}` gets `{challenge}` and `POST /agent/enroll/finish {challenge, signature}` with purpose `enroll` stores `{machine, publicKey}` in the hub's `agents.json` (0600, atomic, strict like `devices.json`). Machine names: `[A-Za-z0-9-]{1,24}`, unique, never the hub's own name; a name can be re-enrolled only after `labterm admin agent-remove <Name>`.
- **Connection** (`GET /agent/connect`, WebSocket): the hub sends `{"type":"challenge","challenge"}`; the agent answers `{"type":"hello","machine","signature"}` (purpose `connect`); the hub answers `{"type":"ready"}` or closes. One live connection per machine; a newer one replaces the older. The agent reconnects with capped backoff (1 s doubling to 60 s, jittered).
- **Requests** on the connection, JSON text frames, the hub asks and the agent answers with the same `id`:
  - `{"type":"list","id"}` → `{"type":"result","id","shells":[{"name","attached"}]}`;
  - `{"type":"create","id","name"?}` → `{"type":"result","id","name"}`;
  - `{"type":"end","id","name"}` → `{"type":"result","id"}`;
  - `{"type":"attach","id","name","stream"}` → the agent opens a stream (below), then `{"type":"result","id"}`;
  - errors: `{"type":"result","id","error":"not_found"|"limit"|"bad_request"|"unavailable"}`.
  Names are `lab-term-*` exactly as `internal/shells` checks them; the agent uses `internal/shells` and `internal/term` unchanged.
- **Stream** (`GET /agent/stream`, WebSocket, one per attached tab): the hub sends a challenge; the agent answers `{"type":"stream","machine","stream","signature"}` (purpose `stream`, with the stream id). Then binary frames are PTY bytes both ways and hub-to-agent text frames are `{"type":"resize","rows","cols"}` only, as on `/ws`. The PTY starts on the first resize (as `lazyTerminal`). Either side closing ends it.

## Lanes

- **Lane AG (the agent):** `terminal/gateway/cmd/labterm-agent/` and `terminal/gateway/internal/agent/`. Key handling, enroll, connect with reconnect, request handling over `internal/shells`, streams over `internal/term`, graceful SIGTERM. Tests against an in-process fake hub (`httptest` with `github.com/coder/websocket`); sandbox-denied listeners skip and are listed. Builds for linux/amd64 and darwin/arm64.
- **Lane HB (the hub):** `terminal/gateway/internal/agents/` (registry of enrolled agents, `agents.json`, enrollment codes, live connections, request/response by id with timeouts, stream rendezvous), routes in `internal/api` (`/agent/enroll`, `/agent/enroll/finish`, `/agent/connect`, `/agent/stream`; `GET /api/machines` → `{machines:[{name, online, local}]}`; `machine` added to `/api/shells` (query for GET, body for POST), `/api/shells/end`, `/api/ticket`, and `/ws?ticket&shell&machine`), admin commands `agent-code`, `agent-remove`, `agents`, and wiring in `cmd/labterm`. Tickets bind session, machine and shell. The kill switch and revoke close agent streams too; killed refuses `/agent/*` (503). Agent routes sit behind the gate's Host check; they carry no session cookie and are authorized by the agent signature only.
- **Lane page (the lead):** the picker lists machines from `/api/machines`, tabs are keyed machine plus shell, labels read `<machine> <n>`.

## Contract additions for the page

- `GET /api/machines` → `{machines: [{name, online, local}]}` (session).
- `GET /api/shells?machine=<name>` (omitted means the hub) → as before; `POST /api/shells {machine?, name?}`; `POST /api/shells/end {machine?, name}`; `POST /api/ticket {machine?, shell}`; `/ws?ticket=…&shell=…&machine=…` (machine omitted means the hub).
- An offline machine: `503 {"error":"unavailable"}`.

## Verification

AGENTS.md §5 Go rules. Every new route and every refusal has a test that failed first. Run `go vet ./...` and `go test ./...` (the `internal/term` hopper test may time out in a sandbox: say so), both builds.
