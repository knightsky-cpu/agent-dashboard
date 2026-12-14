# P1 design: the read-only event spine (v2, after independent review)

The owner approved these defaults on 2026-12-06:
- D3: a Python collector;
- D4: the hub pulls over SSH;
- D17: a resident collector on every machine, once E6 passes;
- D18: a restricted read-only key;
- D19: new SSH aliases on tailnet names;
- D21: SQLite;
- D22: server-sent events (SSE);
- D8: metadata plus redacted commands;
- D9: the default retention periods.

This file is the **contract** between the two P1 lanes. Change it only through the lead.

## 1. Shape

```
each machine                                  hub (the Alpha today, the Delta later)
collector.py run  ──writes──►  spool/*.jsonl
                                  ▲
collector.py read ◄──SSH (restricted key)──── hub_pull.py ──► hub_store.py (SQLite) ──► live.py /events (SSE)
                                                                                    └──► /history, /snapshot, /live.json
```

- **Read-only everywhere.** The collector never signals or changes anything, and the hub never runs anything on a machine except `collector.py read`.
- **The old probe path stays as the fallback.** Any machine whose collector is not enabled, or is not fresh, is read exactly as today.

## 2. Python versions (all P1 code)

- **Every file under `skill/scripts/` must run on Python 3.9**, and so must every test file. That covers the collector, probe, the hub modules, and the edits to `live.py` and `snapshot.py`, because `python3` can resolve to `/usr/bin/python3` (3.9.6) on the Mac.
- **Forbidden 3.10+ features:**
  - `match`;
  - `X | Y` in annotations that are evaluated at run time;
  - parenthesized multi-item `with`;
  - `zip(strict=)`;
  - `TestCase.enterContext` (3.11). Use `contextlib.ExitStack().enter_context`, which is fine;
  - `TemporaryDirectory(ignore_cleanup_errors=)`;
  - `assertNoLogs`;
  - `int.bit_count`.

  `str.removeprefix` is allowed (3.9).
- **Both interpreters:** the full suite runs under `python3` and under `/usr/bin/python3`.
- **A syntax-guard test per lane.** Each lane adds one coverage test that walks the AST and source of that lane's files. It fails on `ast.Match`, on a multi-item `with` written in parentheses, and on `X | Y` in annotations. Note that `/usr/bin/python3` (3.9.6) **accepts** a parenthesized `with`, so `py_compile` under 3.9 alone does not catch it.

## 3. The event envelope (one JSON object per line)

```json
{"v":1,"kind":"host.sample","host_id":"alpha","epoch":"3f2c…","boot_id":"b81e…","host_seq":42,"ts":1765000000.123,"mono":98765.432,"provenance":"observed","source":{"adapter":"sampler","version":"1"},"data":{}}
```

**Serialization:** every line is `json.dumps(obj, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n"`.

| Field | Type | Meaning |
|---|---|---|
| `v` | int | Always 1 |
| `kind` | str | One of the kinds in §4 |
| `host_id` | str matching `re.fullmatch(r"[a-z0-9-]{1,32}")` | From the collector's config |
| `epoch` | str, `re.fullmatch(r"[0-9a-f]{32}")` | Random; made once when the collector's state is created. A new epoch means the sequence restarted. |
| `boot_id` | str, ≤ 64 chars | From `state.json`. It is refreshed whenever the collector starts: Linux `/proc/sys/kernel/random/boot_id`, macOS `sysctl -n kern.bootsessionuuid`. |
| `host_seq` | int ≥ 1, never a bool | Reserved and saved **before** the line is written, so a crash leaves a missing number, never a reused one |
| `ts` | float | Wall clock, epoch seconds: `float(round(x, 3))` |
| `mono` | float | `float(round(time.monotonic(), 3))` |
| `provenance` | `"observed"` or `"inferred"` | |
| `source` | `{"adapter": str, "version": str}` | |
| `data` | object | Only the keys listed in §4 |

**Limits:**
- Every string anywhere in `data` is capped at 200 characters, and a line over 262 144 bytes is never written.
- The hub accepts int or float for `ts` and `mono`, rejects bool, and rejects non-finite numbers.

## 4. Kinds and their `data` (only these keys)

**Collector kinds:**

| Kind | `data` |
|---|---|
| `collector.start` | `{"version": "1", "python": "3.9", "os": "Linux"\|"Darwin"}` |
| `heartbeat` | `{}`. Sent every 30 s. |
| `host.sample` | Exactly the object `probe.py` prints, with each `procs` group gaining `"pids"` (sorted root pids) and `"wt"` (12 lowercase hex worktree id or null). A group spanning different or unresolved worktrees has null `wt`. Its top-level keys are `ok`, `cores`, `load`, `mem_total`, `mem_used`, `mem_used_pct`, `mem_note`, `procs` and `sys`. Nested content is limited only by depth (≤ 6) and size (≤ 64 KiB). |
| `git.worktrees` | `{"repos": [{"repo": str, "worktrees": [{"id": str, "name": str, "kind": "main"\|"linked"\|"clone", "branch": str\|null, "detached": str\|null, "missing": bool, "head_mtime": number\|null}]}]}`. Sampler metadata only; rules below. |
| `proc.start` / `proc.exit` | `{"pid": int, "start": float, "tool": "claude"\|"codex"\|"agy", "label": str}` |
| `session.start` / `session.update` / `session.end` (claude) | `{"harness": "claude", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"}`. `pid` is an int and the rest are strings, with `""` when missing or mistyped. `session.end` carries the last full set. |
| `session.start` (codex) | `{"harness": "codex", "session_id": str, "version": str}` |
| `turn.start` / `turn.end` | `{"harness": "codex", "session_id", "turn_id"}`, plus `"duration_ms": int` on `turn.end` |
| `token.usage` | `{"harness": "codex", "session_id", "total_tokens", "input_tokens", "output_tokens", "context_window", "last_input_tokens", "observed_at": number\|null, "rate_limits": {"primary"\|"secondary": {"used_percent": number, "window_minutes": int, "resets_at": int}}}`. Every part is optional and present only when it has the right type. `last_input_tokens` is the newest turn's input tokens (what fills the context window); `input_tokens` is the session's cumulative total. |
| `accounts.reading` (AI1) | `{"provider": "claude"\|"codex"\|"agy", "source": "command"\|"statusline", "account": {"state": "signed_in"\|"signed_out"\|"unknown", "email_masked"?: str, "plan"?: tier}, "meters": [{"group", "label", "window", "used_percent"?: number, "resets_at"?: number}], "read_at": number\|null, "attempt_at": number, "error"?: category}`. See the AI1 rules below. |
| `compaction` | `{"harness": "codex", "session_id": str, "window_number": int}` |
| `adapter.unsupported` | `{"adapter": str, "reason": <one of the fixed reasons>}` |

The fixed reasons for `adapter.unsupported` are `"missing or mistyped field"`, `"first line not session_meta"` and `"line too long"`. A reason never contains a path or exception text.

**`source.adapter` values:**
- `collector`: `collector.start` and `heartbeat`;
- `sampler`: `host.sample`, `git.worktrees`, `proc.start` and `proc.exit`;
- `claude-register`: the Claude session events;
- `codex-rollout`: the Codex events;
- `hub`: hub events.
- `account-reader`: completed fixed-command readings;
- `account-statusline`: masked Claude/agy status-line readings.

**AI1 account readings (owner-approved per-machine amendment, 2026-12-07).**

- `accounts_enabled` in the collector config is a boolean, default false. It enables only the dedicated command worker. Separately installed observers remain passive. The collector loop alone emits completed readings; the worker has two coalescing completion slots and never writes the spool. Usage runs every 300 s and identity every 1800 s, with an additional independent 0–30 s jitter at startup and after completion, using monotonic deadlines. Each fixed command uses its own private folder under the collector's `accounts/`, no stdin, a 30 s timeout and a streaming 1 MiB output cap. Commands start a new session/process group; timeout, cap and shutdown kill the group only while its leader is unreaped. Normal reaped completion signals nothing; missing groups and macOS zombie-only EPERM are harmless cleanup results. Shutdown sets the stop event, cancels the running group and joins the reader for at most 2 s. Slow process start-key lookup happens outside the shared tracking lock.
- `read_at` is the oldest successful component observation included, in epoch seconds; null means none has succeeded. `attempt_at` is the latest component attempt completion, also seconds. A failure can retain dated usage; its account becomes unknown. Claude is signed out only on parsed `loggedIn: false` with exit 1. A confirmed logout has no meters and suppresses usage commands until a later identity reading confirms sign-in. Logout or failed identity without an included observation has null `read_at`. On a wall-clock step back, cached observations dated after the attempt are omitted while the failure is still emitted. Independently polled identity and usage carry `error: identity_unverified` when combined: even matching masks do not establish a pairing or rule out account switching.
- Fixed errors: `timeout`, `missing`, `exit`, `runner`, `too_large`, `unsupported`, `identity_unverified`. No raw output or error text. Plans: `free`, `pro`, `max`, `team`, `enterprise`, `ultra`, `plus`, `business`, `education`, `api`. Unknown tiers are omitted. The email is `hidden` or exactly one ASCII alphanumeric initial, `•••@`, another ASCII alphanumeric initial, `•••.`, and 2–12 ASCII letters; other values are omitted by downstream validation.
- Meters: at most 64; required fixed vocabulary `group`, `label`, `window`. Groups: `weekly`, `session`, `claude`, `codex`, `Gemini Models`, `Claude and GPT models`. Labels: `all`, `primary`, `secondary`, `Gemini`, `Claude and GPT`, `Sonnet`, `Opus`, `Haiku`, `Claude Sonnet`, `Claude Opus`, `Claude Haiku`, `Gemini Pro`, `Gemini Flash`, and synthetic `Model-A`, `Model-B`. Windows: `5h`, `7d`, `quota` (duration unavailable), or integer minutes 1–525600. Percent is finite 0–100; resets are finite epoch seconds 0–100000000000. Timezone-aware ISO source resets are converted to seconds. Unknown meters fail closed or mark coverage `unsupported`; count-only/disabled agy buckets carry no invented percentage and mark coverage unsupported. No claim of exhaustive vendor coverage is made.
- Status-line stdin is capped at 1 MiB; one line at most 4096 bytes goes to `inbox/accounts-<provider>.jsonl`, with the hooks' private-directory, no-symlink, single-write, lock/retry, cap, rollback and retirement rules. Claude keeps only `rate_limits.five_hour` and `seven_day`; agy masks email immediately, allow-lists tier and known quota buckets (`gemini`, `gemini_pro`, `gemini_flash`, `claude`, `claude_gpt`), and drops everything else. Nothing follows transcript or input paths. Observer invocation: `python3 -I statusline_observer.py claude` (or `agy`), alongside the existing display command; installation/composition is the lead's separate step.
- Commands inherit `LAB_ROLE=account-reader`. The collector excludes this declared hook role and its own pid/start-key pairs and active command process groups from activity hooks, register events and sampled process groups. It reads no other process's environment.
- A new `session.start`, or the first hook turn/tool event for a session, schedules the harness's identity and usage jobs within 60 s. Requests coalesce in the existing worker, with a 60 s floor after a harness reading and no per-agent process. Session deduplication retains the newest 4096 distinct harness/session keys in memory; older keys are evicted in insertion order. The per-harness minute floor still applies after eviction. Codex remains passive and starts no command.
- The hub refuses Codex readings claiming identity, and signed-out readings with meters. It validates every field again and retains the newest host sequence per machine/provider/source in `latest_accounts`, in the same transaction as ingest. Epoch change clears this cache. `/snapshot` hosts with readings gain `accounts: {<provider>: {<source>: <reading>}}`; absence means no reading. The latest cache survives event retention and restart, like the latest sample; its dates and host staleness remain explicit. Passive `token.usage.rate_limits` additionally updates `codex/session` readings with account unknown and integer-minute windows. `session` is hub-derived only, never accepted from a collector reading. Token envelopes keep `ts` as the collector poll time for existing page consumers. Their optional `data.observed_at` carries the rollout token event's own timestamp, or null when absent, invalid or pre-1970. Codex/session readings use only this source observation time for `read_at` and ordering, rather than sequence or envelope poll time. The rollout does not expose when carried rate-limit values were originally observed. Unknown or missing observation time does not update the account cache; the private pending checkpoint preserves source time across throttle/restart. A partially expressible reading drops invalid meters and carries `error: unsupported`; one with no usable meters leaves the previous reading intact. Readings with a reset at or before the collector reply time cannot replace the cached reading. Token events without usable limits leave the last dated reading intact.

`adapter.unsupported`'s `data.adapter` uses the same string.

**Hub-only kinds** (a collector line with these kinds is rejected):
- `gap`: `{"from_seq": int, "to_seq": int}`
- `collector.reset`: `{"old_epoch": str\|null, "new_epoch": str}`

Hub events have:
- `host_seq` null;
- `ts` equal to the hub's ingest time;
- `mono` null;
- `boot_id` from the reply header;
- `epoch` from the header;
- `source` `{"adapter": "hub", "version": "1"}`;
- `provenance` `"observed"`.

**PW2 worktree carve-out (owner, 2026-12-07).** Worktree/branch metadata appears only in `git.worktrees` and the `host.sample.procs[].wt` link. Never copy a full path, cwd, remote URL or config value. Uncommitted changes are not collected.

- Discovery starts at the already resolved agent cwd, checking that directory and at most 12 parents for the first `.git`. It reads files only, never executes Git or another command. A normal `.git` directory supplies `HEAD`; a linked `.git` file supplies `gitdir: <path>` and its administrative directory supplies `commondir`, `gitdir` and `HEAD`. Linked locations must use the standard `<common .git>/worktrees/<entry>` layout, resolve `commondir` back to that `.git`, and have matching backlinks. Arbitrary external gitdir targets are skipped.
- Enumerate the main worktree and `<common .git>/worktrees/*/gitdir`; missing worktree folders retain their metadata with `missing: true`. A valid `HEAD` is `ref: refs/heads/<branch>` or 40 hex digits (detached: first 7, lowercase). Invalid or unreadable entries are skipped whole. No config, index, objects, other refs or logs are read.
- Each file read is at most 4096 bytes; nonregular files, symlinks (including directory components), loops and unreadable paths are skipped. At most 40 repos and 200 worktrees are reported per machine. `id` is the first 12 lowercase hex digits of SHA-1 of the absolute normalized worktree path's filesystem bytes; paths are never emitted or persisted.
- An optional `<collector home>/worktree-roots`, owned by the current user and exactly mode 0600, contains at most 8 absolute roots, one per line (also at most 4096 bytes total). With no file there is no additional scan. Only direct subfolders with a `.git` directory are standalone clones; a clone is its own repo and its main entry has `kind: "clone"`. No remote identity is inferred. Linked entries remain `kind: "linked"`.
- Folder names are 1–64 ASCII letters, digits, spaces, dots, underscores or hyphens; `.` and any `..` substring are refused. This conservative rule also rejects slashes, backslashes, emails and controls. Branches are 1–120 characters from `[A-Za-z0-9._/-]`, with no leading slash or `..` substring. Invalid values are dropped by discovery, never repaired. Exactly one of branch or detached is non-null. `head_mtime` is the finite modification time of the same opened `HEAD`, or null on the wire.
- The sampler emits its first inventory, then at the first sample at least 60 monotonic seconds after the previous emission, and on any metadata set change (order alone is ignored). Empty inventories are emitted too. A failed discovery keeps the hub's prior inventory and retries on the next sample. Cadence state is memory-only, so a collector restart emits again.
- Collector and hub independently revalidate the exact inventory fields, all nested types, names, IDs, limits and the sampler source. Unknown fields and invalid values reject the entire event; they are never truncated or repaired. IDs must be unique within an inventory. `wt`, when present, is revalidated before generic sample string truncation. Older collectors' groups without `wt` remain accepted.

**Never copied from any source:**
- prompts, responses, messages, instructions or agent output;
- `cwd`, repository URLs, socket paths, account or user IDs, or bridge and host session IDs.

**Never read:** any other process's environment.

Masked email and allow-listed plan are permitted in `accounts.reading` only; raw identity, account IDs, organisation names, paths and conversations remain forbidden.

## 5. The spool and its state (on each machine)

- **Home:** `$LAB_COLLECTOR_HOME`, default `~/.lab-collector`.
  - Folders: `os.makedirs(..., exist_ok=True)` followed by `os.chmod(path, 0o700)`.
  - Files: created with mode 0600.
  - Tests always set the home to a temporary folder.
- **Installed files:** `bin/collector.py`, `bin/probe.py`, `bin/lab_address.py`, `bin/account_reader.py`, `bin/accounts_feed.py` and `bin/deploy_code.py` are installed together by the lead, even when accounts are disabled. Both `run` and `read` import the shared address rule and account modules from beside `collector.py`. Install `statusline_observer.py` with `accounts_feed.py` beside it for an approved status-line observer.
- **`config.json`:** `{"host_id": ..., "sample_interval": 15, "adapter_interval": 2, "max_segment_bytes": 20971520, "max_segments": 5}`. Only `host_id` is required.
- **`state.json`**, written atomically (temp file, then `os.replace`):
  - `{"epoch", "boot_id", "host_seq", "claude": {"<pid>:<sessionId>": {...last full set}}, "codex": {<path>: {"offset", "session_id", "version", "unsupported", "last_usage_ts", "pending_usage"}}, "procs": {"<pid>:<raw start key>": {"pid", "start", "tool", "label"}}}`
  - **When state is saved:** adapters and the sampler change `claude`, `codex` and `procs` in memory **before** the `emit` that reports the change, so emit's own save covers it. `save_state()` also runs once at the end of every `poll` and `sample_once`.
- **`spool/seg-<first_seq:012d>.jsonl`:** append-only segments.
  - A segment rolls over when the next line would pass `max_segment_bytes`.
  - Segments beyond `max_segments` are deleted, oldest first.
- **Opening the spool (writer side), in order:**
  0. create the folders, then take `fcntl.flock(LOCK_EX | LOCK_NB)` on `lock` **before anything else**. A second instance raises `RuntimeError("already running")` and leaves every file byte-identical. `Spool.close()` releases the lock.
  1. create or load state. An existing but unparseable `state.json` raises `RuntimeError("state unreadable")`. It never silently starts a new epoch.
  2. truncate the newest segment after its last `\n`, which removes a torn tail;
  3. set `host_seq = max(state.host_seq, the highest host_seq in the spool)`.
  - **New epoch:** when state is created fresh (a new epoch), any existing segments are deleted first.
- **Failed writes:** `emit` records the segment's size before writing and truncates back to it if the write raises.
- **Loading `probe`:** it is loaded only for `run`, by `load_probe(bin_dir)` using `importlib.util.spec_from_file_location("probe", <bin_dir>/probe.py)`. Under `-I` the script's own folder is not on `sys.path`.
  - `read` never loads it.
  - The service command is `/usr/bin/python3 -I -B ~/.lab-collector/bin/collector.py run`.

## 6. The read protocol (`collector.py read`)

- **The command:** the hub runs it over SSH as the forced command of the restricted key. It takes its request from `SSH_ORIGINAL_COMMAND`, or from argv when run locally. `main` dispatches only on `argv[1]`, and `SSH_ORIGINAL_COMMAND` is used **only** as the request text for `read`.
- **The request** must satisfy `re.fullmatch(r"read (0|[1-9][0-9]{0,17})( [1-9][0-9]{0,4})?", text)`, and `max ≤ 20000`; the default max is 5000.
  - **Refused**, with `refused` on stderr and exit code 2: anything else, including a `max` over 20000.
  - **Not initialized**, with `not initialized` on stderr and exit code 3: `config.json` or `state.json` is missing or unreadable.
- **Reading only:** `read` uses a read-only loader and never `Spool()`, never locks and never creates or writes anything.
- **Choosing segments:** by file name only. Open the newest segment whose `first_seq ≤ since + 1`, and every segment after it, but never older ones, for the events output. (Only the header's `last_seq` may look at older segments, newest first, when the newer ones hold no complete line.) Stop as soon as `max` events have been written.
- **Output range:** only events with `since < host_seq ≤ header.last_seq`. The header is computed first, and lines appended after it are left for the next pull.
- **Skipped while reading:**
  - a final line with no `\n`;
  - lines that fail to parse;
  - lines whose `epoch` differs from the state's epoch;
  - segments that vanish between listing and opening.
- **The output** is JSON lines.
  - The first line is a header: `{"v": 1, "host_id", "epoch", "boot_id", "first_seq", "last_seq", "now"}`.
    - `first_seq` is the first host_seq of the oldest segment, or `last_seq + 1` when the spool is empty.
    - `last_seq` is the host_seq of the newest complete line, or `state.host_seq` when the spool is empty.
    - `now` is the wall clock at reply time, `float(round(time.time(), 3))`.
  - Then each event with `host_seq > since`, in order, up to `max`.

## 7. The hub

**Configuration.** Each machine in `dashboard.json` may carry `"collector": {"enabled": true, "ssh": "<alias>", "host_id": "<optional>"}`.
- `alias` must satisfy `re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")` (never a leading `-`).
- `host_id` defaults to the machine `id`, and must satisfy the host_id pattern; otherwise the machine is skipped with a logged kind.
- **Restart needed:** enabling or disabling a collector needs a restart of `live.py`.

**Store.** SQLite in WAL mode at `<dashboard_dir>/.state/hub.sqlite`. The folder is chmod 0700 and the database file 0600.
- `hosts(host_id PK, epoch, last_seq, boot_id, last_ok, last_error, stale_since, offset_s, offsets_json, latest_sample, latest_sample_seq, latest_sample_ts, rollup_wm_60, rollup_wm_900, latest_worktrees, latest_worktrees_seq)`
- `events(id INTEGER PRIMARY KEY AUTOINCREMENT, host_id, epoch, host_seq, kind, ts_host, ts_ingest, provenance, body, UNIQUE(host_id, epoch, host_seq))`. Hub events have a NULL host_seq, so they never clash.
- `rollups(host_id, res, bucket, cpu_pct, mem_pct, load1, n, PRIMARY KEY(host_id, res, bucket))`

**Ingest:** `ingest(host_id, header, raw_lines, since, now)` returns `(inserted, rejected, repull)`, all in one transaction.
- **The header** is parsed with the same `parse_constant=<raise>` as the event lines. A bad header raises `BadHeader`, after `record_error("bad header")`. The caller then skips `mark_ok`.
  - `v` must be 1, and `boot_id` a string of at most 64 characters;
  - `host_id` must equal the configured id;
  - `epoch` must be 32 hex characters;
  - the numbers must be ints (not bools) with `first_seq ≤ last_seq + 1` and `last_seq < 10**18`;
  - `now` must be finite.
  - A bad header means `record_error("bad header")`, and nothing is stored.
- **The stored body** is rebuilt from known fields only:
  - the envelope fields `kind`, `host_id`, `epoch`, `host_seq`, `ts` and `mono` (hub events: `host_seq` and `mono` null, `ts` the ingest time);
  - `v == 1`;
  - `provenance` from its set;
  - `source.adapter` and `source.version` strings of at most 64 characters;
  - `boot_id` of at most 64 characters;
  - the cleaned `data`.

  Unknown top-level keys are dropped. A mistyped optional part inside `data` is dropped while the event is kept. A mistyped required field rejects the event.
- **Each line:**
  - reject anything over 262 144 bytes;
  - parse with `json.loads(line, parse_constant=<raise>)` and catch every `Exception`;
  - validate it.
- **Validation rejects:**
  - any kind that is not a collector kind;
  - an event `host_id` that differs from the configured id;
  - an `epoch` that differs from the header's;
  - a `host_seq` that is not an int in `(since, header.last_seq]` and strictly increasing within the reply;
  - non-finite numbers or a bool where a number is expected;
  - `data` keys outside the §4 allow-list for that kind, which are removed (re-truncating strings to 200);
  - a `host.sample` nested deeper than 6, or larger than 64 KiB once serialized, which is rejected.
- **Unknown host:** create the row with the header's epoch and boot_id, with no reset. If `header.first_seq > since + 1`, insert a `gap`.
- **Epoch change:** always set `hosts.epoch` and `hosts.boot_id` to the header's values, clear `latest_sample`, `latest_sample_seq`, `latest_sample_ts`, `latest_worktrees` and `latest_worktrees_seq`, and insert **one** `collector.reset`.
  - If `since != 0`, store nothing else from the reply, set `last_seq = 0`, and return `repull = True`.
  - If `since == 0`, ingest normally, including the gap rule.
- **Gap (same epoch):** if `header.first_seq > since + 1`, insert `gap {"from_seq": since+1, "to_seq": first_seq-1}`.
- **New `last_seq`:** `max(since, the highest integer host_seq in (since, header.last_seq])` across every line that parsed, **including rejected and duplicate lines**, and also at least `header.first_seq - 1` whenever a gap was recorded (the seqs below `first_seq` are gone from the spool, and the gap event already says so). `repull` is true when that value is below `header.last_seq` **and** it moved past `since` in this ingest (or a gap was recorded), so a reply that makes no progress never causes an immediate re-pull; the normal interval or backoff applies instead. An empty reply with no gap keeps `last_seq = since`. So a gap is recorded once, not on every pull. In the same epoch, `since` above `header.last_seq` keeps `last_seq = since` and stores nothing.
- **`latest_sample`:** replaced only by a `host.sample` with a higher `host_seq` in the current epoch. `latest_sample_ts` is its `ts`.
- **`latest_worktrees`:** the validated data object of the newest `git.worktrees` in the current epoch, replaced only on a higher `host_seq`. It is independent of sample freshness and pull staleness, retained through pruning and restart, and cleared on epoch reset. Existing databases gain nullable `latest_worktrees` and `latest_worktrees_seq` columns without changing samples.
- **Duplicates** count neither as inserted nor as rejected.

**Freshness.**
- **Pull staleness:** a host is stale when `last_ok` is NULL or `now - last_ok > 3 × interval`. `stale_since` is **derived when read**:
  - `last_ok + 3 × interval` when the host is stale and `last_ok` is set;
  - the hosts row's creation time when `last_ok` is NULL;
  - null otherwise.
- **Sample freshness:** a sample is fresh when `now - (latest_sample_ts + (offset_s or 0)) ≤ 90 s`.
- **`/live.json`** uses a sample only when the host is **not** stale **and** the sample is fresh.

**Clock offset.** For each successful pull, the offset is `(t_before + t_after) / 2 - header.now`. Pulls whose round trip is over 2 s are discarded. `offset_s` is the median of the last 20 offsets, kept in `offsets_json`.

**Rollups and retention (D9).** Rollup runs **before** prune, every 10 minutes.
- **Which buckets:** rollups cover only **closed** buckets past the per-host watermark: `bucket = floor(ts_ingest / res) * res`, closed when `bucket + res ≤ now`.
- **Building them:** the 60 s rows come from `host.sample` events; the 900 s rows come from the 60 s rows.
- **Values:**
  - `cpu_pct` is the mean of the numeric `data.sys.cpu_pct`;
  - `mem_pct` is the mean of the numeric `data.mem_used_pct`;
  - `load1` is the mean of `data.load[0]`;
  - `n` is the number of samples, weighted by `n` for the 900 s rows;
  - an all-null column is NULL.
- **No rewrites:** a bucket is never rewritten once it is behind the watermark.
- **Prune,** by `ts_ingest < now - retention`, strictly:
  - `host.sample`: 24 h;
  - other events: 30 d;
  - 60 s rollups: 30 d;
  - 900 s rollups: 365 d.

**Pull.** `runner(argv, timeout)` returns `(returncode, stdout_bytes, capped)` and raises `TimeoutError` on a timeout.
- **The production runner, `ssh_runner`,** uses `Popen(stdin=DEVNULL, stderr=DEVNULL)`, reads at most 64 MiB + 1 bytes, and kills the process at the cap or after a 20 s timeout.
- **The argv:** `["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "IdentitiesOnly=yes", "--", alias, "read", str(last_seq), "5000"]`
- **At the cap:** `ssh_runner` returns the killed process's return code with `capped = True`. `pull_once` checks `capped` **first** and ignores the return code. It drops the trailing partial line, ingests the complete lines, and re-pulls only if that ingest made progress (the same progress guard as `repull`); otherwise the normal interval applies.
- **Exit codes:**
  - 3 means `record_error("not initialized")`;
  - 2 means `"refused"`;
  - any other non-zero code means `"exit <n>"`;
  - a timeout means `"timeout"`.
  - In every case nothing is ingested and no output is stored.
- **Scheduling:** `Puller.tick(now)` starts a short thread for each due machine, with never more than one pull in flight per machine.
  - `next_due` is set when a pull **completes**, and machines with a pull in flight are left out of the next-due calculation.
  - `tick` returns `max(0.5, seconds until the next idle machine is due)`, so it never returns 0.
- **Config problems:** `select_machines` skips machines whose resolved host_id duplicates another's, and names them.
- **Startup failure:** if `start_hub` raises, `live.main` logs only the exception type and sets `STATE["hub"] = None`. The routes then return 404 and `/live.json` uses the probe.
  - **Backoff after failures:** 3, 6, 12, 24, 48, 60, 60, … seconds, and back to 3 on success.
  - **Housekeeping:** `run(stop)` is `while not stop.wait(self.tick(time.time()))`, plus rollup and prune every 10 minutes.
  - **Errors:** every exception is caught per pull and per tick, so the thread never dies.

**HTTP** (owner exception, 2026-12-06: three new GET routes, behind the existing Host and `?k=` checks).
- **No store:** with no machine enabled, all three routes return 404.
- **Bad parameters:** a non-integer `since`, `limit` or `Last-Event-ID` returns 400. `limit` is clamped to 1–1000 and `since` to at least 0.
- **`/events` (SSE):**
  - **Starting point:** `Last-Event-ID` wins over `?since=`; with neither, the stream starts at the current maximum id.
  - **First message:** `retry: 3000`.
  - **Each event:** `id: <id>`, then `event: <kind>`, then `data: <one-line JSON>` (newlines escaped by the JSON encoding, `allow_nan=False`). The JSON is the stored envelope plus `"id"` and `"ts_ingest"`, and the same object appears in `/history`.
  - **Empty store:** `id_range()` returns `(0, 0)` when there are no events.
  - **Keep-alive and limits:** a `: ping` every `SSE_PING` (15 s), and at most `SSE_MAX_CLIENTS` (24; 8 until the owner raised it on 2026-12-14) clients, with HTTP 503 beyond that. The client slot is released in `finally`.
  - **Reset:** `event: reset`, with `id: <max_id>` and `data: {"store_id": <store_id>}` (browsers drop events with no data), is sent and the stream ends when `max_id - since > 10000`, `since < min_id - 1`, or `since > max_id` (the store was recreated).
  - **Store identity:** `store_id` is 16 random hex characters created with the database and kept in a `meta` table. It appears in the reset data and in `/snapshot`, so a long-lived page can tell that ids restarted.
  - **Locking:** the stream never holds `live.LOCK`.
- **`/history?since=&limit=`:** `{"events": [...], "next": <last id returned, or since when the result is empty>}`.
- **`/snapshot`:** `{"last_id", "store_id", "hosts": {<host_id>: {"machine_id", "last_seq", "stale", "stale_since", "offset_s", "sample_fresh", "latest_sample", "worktrees"}}}`. `machine_id` is the `dashboard.json` machine `id` the host_id belongs to (or null if no enabled machine maps to it), so the page never needs the SSH alias. `latest_sample` is the `data` object of the newest `host.sample` (not the full envelope), or null. `worktrees` is the newest validated `git.worktrees` data object, or null before any inventory in the current epoch. The existing snapshot assembly forwards it with the same Host/key checks and machine mapping. `ts_ingest` everywhere is epoch seconds (float), like `ts`.
- **`/live.json`:** the same shape as today. Per machine: if its collector is enabled, it is in the running Puller, it is not stale and its sample is fresh, use `sane(copy of latest_sample)`. Otherwise use the probe exactly as today. The machines list served to the browser never includes a machine's `collector` block (it carries the SSH alias).

## 8. Lead runbook (in order; not Codex)

1. **Install approval:** the owner approves installing the collector files on each machine.
2. **Install:** put `collector.py`, `probe.py`, `lab_address.py`, `account_reader.py`, `accounts_feed.py` and `deploy_code.py` together into `~/.lab-collector/bin`, even when accounts are disabled, with config `host_id` and mode 700. For an approved status-line observer, install `statusline_observer.py` with `accounts_feed.py` beside it. When installing an approved observer hook (`lab_hook.py`, `codex_hook.py` or `agy_hook.py`), also copy `lab_address.py` beside that hook script. The shared modules must be in each script's real directory, including when the script is reached through a symlink. `collector.start` reports the version.
3. **E6:** run the collector for 24 h on the Bravo, Charlie and Echo, by a method the owner approves. On Linux that is linger plus a user unit, or a transient run. Measure against the targets: < 1 % of a core, < 50 MB RSS, < 1 MB/h of spool. Also measure the cost of one `read 0` on a full spool, and the CPU of a `read` every 3 s.
4. **The restricted key:**
   - create `~/.ssh/lab_collector_ed25519` on the hub;
   - on each machine, add an `authorized_keys` line, shown to the owner first:
     `restrict,from="<hub tailnet address>",command="/usr/bin/python3 -I -B ~/.lab-collector/bin/collector.py read" ssh-ed25519 … lab-collector`
   - add aliases with `IdentityFile` set to that key, `IdentitiesOnly yes` and tailnet HostNames;
   - check that `ssh <alias> read 0 1` returns a header and `ssh <alias> id` prints `refused`.
5. **Deploy** H1–H4 to the live dashboard, including `lab_address.py` beside `hub_store.py` in its real directory; no machine is enabled yet, and nothing changes visibly.
6. **Enable** one machine in `dashboard.json`, restart, verify, then the next.
7. **E7:** read the clock offsets from `/snapshot`.
8. **D17:** resident services on every machine.

## 9. Integration order

- **Lane A** merges C1 → C4 in order. Lane B merges H1 → H4 in order. The lanes may interleave.
- **Rebases:** a pass rebased onto a newer `main` keeps its review PASS only if its patch-id is identical and the full suite (both interpreters) passes on the rebased commit. Otherwise it is reviewed again.

## 10. Deferred from P1 (owner, 2026-12-06)

| Item | Goes to | Note |
|---|---|---|
| The agy presence adapter, and E4 (session ↔ process linkage) | P1b, after the lead runs E4 read-only | |
| Command capture with redaction (D8) | P2, with the harness hooks | The collector never sees commands |
| History sparklines on the page | P4, with the Option D rebuild | |

Builders must not implement any of these in P1.
