"""Private SQLite storage for validated collector envelopes (Python 3.9)."""
import ipaddress
import json
import math
from pathlib import Path
import re
import secrets
import sqlite3
import threading


HOST_PATTERN = r"[a-z0-9-]{1,32}"
EPOCH_PATTERN = r"[0-9a-f]{32}"
SAMPLE_KEYS = {"ok", "cores", "load", "mem_total", "mem_used", "mem_used_pct",
               "mem_note", "procs", "sys"}
COLLECTOR_KINDS = {"collector.start", "heartbeat", "host.sample", "proc.start", "proc.exit",
                   "session.start", "session.update", "session.end", "turn.start", "turn.end",
                   "token.usage", "compaction", "adapter.unsupported", "tool.start", "tool.end",
                   "subagent.start", "subagent.stop", "message.send", "approval.wait",
                   "task.create", "task.done", "turn.stop"}
_INTEGER_TOO_LONG = object()


class BadHeader(ValueError):
    """The reply header cannot be trusted; no collector events were ingested."""


def _integer(value):
    return type(value) is int


def _number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def _string(value, limit=64):
    if not isinstance(value, str) or len(value) > limit:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _sqlite_number(value):
    return _number(value) and (not _integer(value) or -(2 ** 63) <= value < 2 ** 63)


def _validate_host_id(host_id):
    if not isinstance(host_id, str) or re.fullmatch(HOST_PATTERN, host_id) is None:
        raise ValueError("invalid configured host_id")


def _reject_constant(value):
    raise ValueError("non-finite JSON number")


def _parse_int(value):
    if len(value.lstrip("-")) > 20:
        return _INTEGER_TOO_LONG
    return int(value)


def _check_finite(value):
    # Check discarded fields too, without serializing the untrusted envelope.
    if value is _INTEGER_TOO_LONG:
        raise ValueError("JSON integer too long")
    if isinstance(value, dict):
        for item in value.values():
            _check_finite(item)
    elif isinstance(value, list):
        for item in value:
            _check_finite(item)
    elif type(value) is float and not math.isfinite(value):
        raise ValueError("non-finite JSON number")


def _json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def _clean(value, depth=1, max_depth=None):
    if max_depth is not None and isinstance(value, (dict, list)) and depth > max_depth:
        raise ValueError("data too deep")
    if isinstance(value, dict):
        return {key: _clean(item, depth + 1, max_depth) for key, item in value.items()}
    if isinstance(value, list):
        return [_clean(item, depth + 1, max_depth) for item in value]
    if isinstance(value, str):
        return value[:200]
    if type(value) in (int, float) and not _number(value):
        raise ValueError("non-finite data")
    return value


def _check_data_keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str) or len(key) > 200:
                raise ValueError("invalid data key")
            _check_data_keys(item)
    elif isinstance(value, list):
        for item in value:
            _check_data_keys(item)


def _address_free(value):
    if not value.strip() or value != value.strip():
        return False
    # Bare integers and two/three-part numbers remain valid task ids.
    number = r"(?:0[xX][0-9A-Fa-f]+|[0-9]+)"
    if re.search(number + r"(?:\." + number + r"){3}", value):
        return False
    if "ipv6-literal" in value.lower():
        return False
    # Whole numbers above 255 end a run, exposing adjacent address pieces.
    # Extend each piece symmetrically with glued edge digits; a whole boundary
    # token is never a glued edge. Full five-part low-number labels stay valid.
    # A left edge uses all trailing digits, even after punctuation or a space.
    parts = re.split(r"[-_]", value)
    start = 0
    while start < len(parts):
        if re.fullmatch(r"[0-9]+", parts[start]) is None or int(parts[start]) > 255:
            start += 1
            continue
        stop = start + 1
        while (stop < len(parts) and re.fullmatch(r"[0-9]+", parts[stop]) is not None
               and int(parts[stop]) <= 255):
            stop += 1
        left = (re.search(r"([0-9]+)$", parts[start - 1])
                if start and re.fullmatch(r"[0-9]+", parts[start - 1]) is None else None)
        right = (re.match(r"[0-9]+", parts[stop])
                 if stop < len(parts) and re.fullmatch(r"[0-9]+", parts[stop]) is None else None)
        extended = parts[start:stop]
        if left is not None:
            extended = [left.group(1)] + extended
        if right is not None:
            extended = extended + [right.group()]
        starts = (0, 1) if left is not None else (0,)
        ends = (len(extended), len(extended) - 1) if right is not None else (len(extended),)
        for first in starts:
            for last in ends:
                chain = extended[first:last]
                if len(chain) == 4 and all(int(part) <= 255 for part in chain):
                    return False
        start = stop
    # Glued letters cannot be distinguished from ordinary hyphenated words;
    # e.g. gaa-bb-cc-dd-ee-ff stays allowed, as does release-1-2-3-4-5.
    if re.search(r"(?<![A-Za-z0-9])(?:[0-9A-Fa-f]{1,2}-){5}[0-9A-Fa-f]{1,2}(?![A-Za-z0-9])", value):
        return False
    # Every run is scanned, even glued to letters; a following %zone is
    # outside the run. Windows include empty tokens so :: is preserved.
    checked = set()
    for match in re.finditer(r"[0-9A-Fa-f:.]+", value):
        pieces = re.split(r"([.:])", match.group())
        tokens, separators = pieces[::2], pieces[1::2]
        # Count nonempty groups once: dense punctuation must not repeatedly
        # rescan the same empty tokens in every bounded window.
        counts = [0]
        for token in tokens:
            counts.append(counts[-1] + bool(token))
        for start in range(len(tokens)):
            for stop in range(start + 2, min(len(tokens), start + 10) + 1):
                groups = counts[stop] - counts[start]
                if not 1 <= groups <= 8:
                    continue  # Only bare :: has no hex digits and remains allowed.
                middle = tokens[start + 1:stop - 1]
                joins = separators[start:stop - 1]
                first, last = tokens[start], tokens[stop - 1]
                # For MACs the existence of any endpoint cut is decided by
                # lengths: choose 2 hex digits for colon, 4 for Cisco dots.
                if (stop - start == 6 and all(join == ":" for join in joins)
                        and first and last and all(1 <= len(token) <= 2 for token in middle)):
                    return False
                if (stop - start == 3 and joins == [".", "."]
                        and len(first) >= 4 and len(last) >= 4 and len(middle[0]) == 4):
                    return False
                if (any(join != ":" for join in joins)
                        or any(len(token) > 4 for token in middle)):
                    continue
                # Any 1..4 digit cut has the same IPv6 group validity. Thus
                # the longest allowed cuts represent every endpoint variant.
                candidate = ":".join([first[-4:]] + middle + [last[:4]])
                if candidate in checked:
                    continue
                checked.add(candidate)
                if (":::" in candidate or candidate.count("::") > 1
                        or ("::" not in candidate and groups != 8)
                        or ("::" in candidate and groups == 8)):
                    continue
                try:
                    ipaddress.IPv6Address(candidate)
                except ValueError:
                    pass
                else:
                    return False
    return True


def _hook_check(value, form):
    patterns = {"id": r"[A-Za-z0-9._:-]{1,128}", "name": r"[A-Za-z0-9 ._:-]{1,64}",
                "recipient": r"[A-Za-z0-9._:-]{1,64}(?: \[[A-Fa-f0-9]{4,16}\])?",
                "error": r"[A-Za-z0-9_-]{1,64}"}
    if form in patterns:
        return (isinstance(value, str) and re.fullmatch(patterns[form], value) is not None
                and _address_free(value))
    if form == "bool":
        return type(value) is bool
    if form == "pid":
        return type(value) is int and 1 <= value <= 2147483647
    if form == "duration":
        return _number(value) and 0 <= value <= 86400000
    return value in ("manual", "auto")


def _hook_metadata(data, fields, optional=None, agent=True):
    if data.get("harness") != "claude":
        raise ValueError("invalid hook harness")
    required = dict(fields, session_id="id", hook_pid="pid")
    result = {"harness": "claude"}
    for key, form in required.items():
        if not _hook_check(data.get(key), form):
            raise ValueError("invalid hook metadata")
        result[key] = data[key]
    optional = dict(optional or {})
    if agent:
        optional["agent_id"] = "id"
    for key, form in optional.items():
        if key in data and _hook_check(data[key], form):
            result[key] = data[key]
    lab = data.get("lab")
    if isinstance(lab, dict):
        clean = {key: lab[key] for key in ("agent_id", "role", "task_id", "parent")
                 if key in lab and _hook_check(lab[key], "name" if key == "role" else "id")}
        if clean:
            result["lab"] = clean
    return result


def _data(kind, data):
    if not isinstance(data, dict):
        raise ValueError("data must be an object")
    _check_data_keys(data)

    def required(fields):
        if any(key not in data or not check(data[key]) for key, check in fields.items()):
            raise ValueError("mistyped required data")
        return {key: data[key] for key in fields}

    string = lambda value: isinstance(value, str)
    codex = lambda value: value == "codex"
    if kind == "heartbeat":
        result = {}
    elif kind == "host.sample":
        result = _clean({key: value for key, value in data.items() if key in SAMPLE_KEYS},
                        max_depth=6)
        if len(_json(result).encode("utf-8")) > 65536:
            raise ValueError("sample too large")
        return result
    elif kind == "collector.start":
        result = required({"version": string, "python": string,
                           "os": lambda value: value in ("Linux", "Darwin")})
    elif kind in ("proc.start", "proc.exit"):
        result = required({"pid": _integer, "start": _number,
                           "tool": lambda value: value in ("claude", "codex", "agy"),
                           "label": string})
    elif kind in ("session.start", "session.update", "session.end"):
        if data.get("harness") == "claude":
            result = required({"pid": _integer})
            result["harness"] = "claude"
            for key in ("session_id", "proc_start", "kind", "entrypoint", "version", "name", "status"):
                result[key] = data.get(key) if string(data.get(key)) else ""
        elif kind == "session.start":
            result = required({"harness": codex, "session_id": string, "version": string})
        else:
            raise ValueError("unsupported session harness")
    elif kind in ("turn.start", "turn.end"):
        fields = {"harness": codex, "session_id": string, "turn_id": string}
        if kind == "turn.end":
            fields["duration_ms"] = _integer
        result = required(fields)
    elif kind == "tool.start":
        result = _hook_metadata(data, {"tool_name": "name", "tool_use_id": "id"})
    elif kind == "tool.end":
        result = _hook_metadata(data, {"tool_name": "name", "tool_use_id": "id", "ok": "bool"},
                                {"duration_ms": "duration"})
    elif kind == "subagent.start":
        result = _hook_metadata(data, {"agent_id": "id", "agent_type": "name"})
    elif kind == "subagent.stop":
        result = _hook_metadata(data, {"agent_id": "id", "agent_type": "name"})
    elif kind == "message.send":
        result = _hook_metadata(data, {"tool_use_id": "id", "recipient": "recipient"})
    elif kind == "approval.wait":
        result = _hook_metadata(data, {}, {"tool_name": "name"})
    elif kind == "task.create":
        result = _hook_metadata(data, {"task_id": "id"}, {"teammate_name": "name"})
    elif kind == "task.done":
        result = _hook_metadata(data, {"task_id": "id"}, {"teammate_name": "name"})
    elif kind == "turn.stop":
        result = _hook_metadata(data, {"ok": "bool"}, {"error_type": "error"})
    elif kind == "compaction":
        if data.get("harness") == "claude":
            result = _hook_metadata(data, {"trigger": "trigger"}, agent=False)
        else:
            result = required({"harness": codex, "session_id": string, "window_number": _integer})
    elif kind == "adapter.unsupported":
        result = required({"adapter": lambda value: value in
                           ("collector", "sampler", "claude-register", "codex-rollout", "claude-hook"),
                           "reason": lambda value: value in ("missing or mistyped field",
                           "first line not session_meta", "line too long")})
    else:  # token.usage: optional fields survive only with their documented types.
        result = {}
        fields = {"harness": codex, "session_id": string, "total_tokens": _integer,
                  "input_tokens": _integer, "output_tokens": _integer, "context_window": _integer,
                  "last_input_tokens": _integer}
        for key, check in fields.items():
            if key in data and check(data[key]):
                result[key] = data[key]
        limits = data.get("rate_limits")
        if isinstance(limits, dict):
            cleaned_limits = {}
            for name in ("primary", "secondary"):
                limit = limits.get(name)
                if isinstance(limit, dict):
                    fields = {
                        key: limit[key] for key, check in (("used_percent", _number),
                        ("window_minutes", _integer), ("resets_at", _integer))
                        if key in limit and check(limit[key])}
                    if fields:
                        cleaned_limits[name] = fields
            if cleaned_limits:
                result["rate_limits"] = cleaned_limits
    return _clean(result)


def _envelope(event, host_id, header, since, previous):
    seq = event.get("host_seq")
    kind = event.get("kind")
    source = event.get("source")
    if (type(event.get("v")) is not int or event["v"] != 1
            or kind not in COLLECTOR_KINDS or event.get("host_id") != host_id
            or event.get("epoch") != header["epoch"] or not _integer(seq)
            or not since < seq <= header["last_seq"] or seq <= previous
            or not _sqlite_number(event.get("ts")) or not _number(event.get("mono"))
            or not _string(event.get("boot_id"))
            or event.get("provenance") not in ("observed", "inferred")
            or not isinstance(source, dict) or not _string(source.get("adapter"))
            or not _string(source.get("version"))):
        raise ValueError("invalid envelope")
    return {"v": 1, "kind": kind, "host_id": host_id, "epoch": header["epoch"],
            "boot_id": event["boot_id"], "host_seq": seq, "ts": event["ts"],
            "mono": event["mono"], "provenance": event["provenance"],
            "source": {"adapter": source["adapter"], "version": source["version"]},
            "data": _data(kind, event.get("data"))}


class Store:
    def __init__(self, path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.parent.chmod(0o700)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        path.chmod(0o600)
        self.db.row_factory = sqlite3.Row
        with self.lock, self.db:
            self.db.execute("PRAGMA journal_mode=WAL")
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS hosts (
                    host_id TEXT PRIMARY KEY, epoch TEXT, last_seq INTEGER DEFAULT 0,
                    boot_id TEXT, last_ok REAL, last_error TEXT, stale_since REAL,
                    offset_s REAL, offsets_json TEXT DEFAULT '[]', latest_sample TEXT,
                    latest_sample_seq INTEGER, latest_sample_ts REAL,
                    rollup_wm_60 REAL, rollup_wm_900 REAL
                );
                CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, host_id TEXT, epoch TEXT,
                    host_seq INTEGER, kind TEXT, ts_host REAL, ts_ingest REAL,
                    provenance TEXT, body TEXT, UNIQUE(host_id, epoch, host_seq)
                );
                CREATE TABLE IF NOT EXISTS rollups (
                    host_id TEXT, res INTEGER, bucket REAL, cpu_pct REAL, mem_pct REAL,
                    load1 REAL, n INTEGER, PRIMARY KEY(host_id, res, bucket)
                );
            """)
            self.db.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('store_id', ?)",
                            (secrets.token_hex(8),))

    def store_id(self):
        with self.lock:
            return self.db.execute("SELECT value FROM meta WHERE key='store_id'").fetchone()[0]

    def _ensure_host(self, host_id, now):
        self.db.execute("INSERT OR IGNORE INTO hosts (host_id, stale_since) VALUES (?, ?)",
                        (host_id, now))

    def _error(self, host_id, kind, now):
        self._ensure_host(host_id, now)
        self.db.execute("UPDATE hosts SET last_error = ? WHERE host_id = ?", (kind, host_id))

    def _insert(self, event, now, serialized=None):
        return self.db.execute("""
            INSERT OR IGNORE INTO events
                (host_id, epoch, host_seq, kind, ts_host, ts_ingest, provenance, body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (event["host_id"], event["epoch"], event["host_seq"], event["kind"],
              event["ts"], now, event["provenance"],
              _json(event) if serialized is None else serialized)).rowcount

    def _hub_event(self, host_id, header, kind, data, now):
        self._insert({"v": 1, "kind": kind, "host_id": host_id, "epoch": header["epoch"],
                      "boot_id": header["boot_id"], "host_seq": None, "ts": now,
                      "mono": None, "provenance": "observed",
                      "source": {"adapter": "hub", "version": "1"}, "data": data}, now)

    def ingest(self, host_id, header, raw_lines, since, now):
        _validate_host_id(host_id)
        try:
            if (not isinstance(header, dict)
                    or type(header.get("v")) is not int or header["v"] != 1
                    or header.get("host_id") != host_id
                    or not isinstance(header.get("epoch"), str)
                    or re.fullmatch(EPOCH_PATTERN, header["epoch"]) is None
                    or not _string(header.get("boot_id"))
                    or not _integer(header.get("first_seq"))
                    or not _integer(header.get("last_seq"))
                    or header["first_seq"] < 1 or header["last_seq"] < 0
                    or header["first_seq"] > header["last_seq"] + 1
                    or header["last_seq"] >= 10 ** 18
                    or not _number(header.get("now")) or not _number(now)):
                raise BadHeader("bad header")
        except BadHeader:
            with self.lock, self.db:
                self._error(host_id, "bad header", now if _number(now) else 0.0)
            raise

        # Untrusted parsing and validation must not block readers or other hosts.
        prepared, rejected, cursor, previous = [], 0, since, since
        for line in raw_lines:
            seq = None
            try:
                if len(line if isinstance(line, bytes) else line.encode("utf-8")) > 262144:
                    raise ValueError("line too long")
                event = json.loads(line, parse_constant=_reject_constant, parse_int=_parse_int)
                if not isinstance(event, dict):
                    raise ValueError("event must be an object")
                seq = event.get("host_seq")
                if _integer(seq) and since < seq <= header["last_seq"]:
                    cursor = max(cursor, seq)
                _check_finite(event)
                body = _envelope(event, host_id, header, since, previous)
                serialized = _json(body)
                serialized.encode("utf-8")
                sample = _json(body["data"]) if body["kind"] == "host.sample" else None
                prepared.append((body, serialized, sample))
            except Exception:
                rejected += 1
            finally:
                if _integer(seq) and since < seq <= header["last_seq"]:
                    previous = max(previous, seq)

        with self.lock, self.db:
            self._ensure_host(host_id, now)
            host = self.db.execute("SELECT * FROM hosts WHERE host_id = ?", (host_id,)).fetchone()
            changed = host["epoch"] is not None and host["epoch"] != header["epoch"]
            self.db.execute("UPDATE hosts SET epoch = ?, boot_id = ? WHERE host_id = ?",
                            (header["epoch"], header["boot_id"], host_id))
            if changed:
                self.db.execute("""UPDATE hosts SET last_seq = 0, latest_sample = NULL,
                    latest_sample_seq = NULL, latest_sample_ts = NULL WHERE host_id = ?""", (host_id,))
                self._hub_event(host_id, header, "collector.reset",
                                {"old_epoch": host["epoch"], "new_epoch": header["epoch"]}, now)
                if since != 0:
                    return 0, 0, True
            if header["first_seq"] > since + 1:
                self._hub_event(host_id, header, "gap",
                                {"from_seq": since + 1, "to_seq": header["first_seq"] - 1}, now)
                cursor = max(cursor, header["first_seq"] - 1)

            inserted = 0
            for body, serialized, sample in prepared:
                seq = body["host_seq"]
                count = self._insert(body, now, serialized)
                inserted += count
                if count and body["kind"] == "host.sample":
                    self.db.execute("""UPDATE hosts SET latest_sample = ?, latest_sample_seq = ?,
                        latest_sample_ts = ? WHERE host_id = ? AND
                        (latest_sample_seq IS NULL OR latest_sample_seq < ?)""",
                        (sample, seq, body["ts"], host_id, seq))
            self.db.execute("UPDATE hosts SET last_seq = ? WHERE host_id = ?", (cursor, host_id))
            return inserted, rejected, cursor < header["last_seq"] and cursor > since

    def record_error(self, host_id, kind, now):
        _validate_host_id(host_id)
        if (not isinstance(kind, str) or (kind not in
                ("timeout", "bad header", "not initialized", "refused")
                and re.fullmatch(r"exit -?[0-9]{1,10}", kind) is None)):
            raise ValueError("unknown error kind")
        if not _number(now):
            raise ValueError("invalid time")
        with self.lock, self.db:
            self._error(host_id, kind, now)

    def mark_ok(self, host_id, now, t_before, t_after, header_now):
        _validate_host_id(host_id)
        if not all(_number(value) for value in (now, t_before, t_after, header_now)):
            raise ValueError("invalid time")
        with self.lock, self.db:
            self._ensure_host(host_id, now)
            offsets = json.loads(self.db.execute("SELECT offsets_json FROM hosts WHERE host_id = ?",
                                                (host_id,)).fetchone()[0])
            if t_after - t_before <= 2:
                offset = t_before / 2 + t_after / 2 - header_now
                if _number(offset):
                    offsets = (offsets + [offset])[-20:]
            ordered = sorted(offsets)
            middle = len(ordered) // 2
            median = None
            if ordered:
                median = (ordered[middle] if len(ordered) % 2 else
                          ordered[middle - 1] / 2 + ordered[middle] / 2)
            self.db.execute("""UPDATE hosts SET last_ok = ?, stale_since = NULL,
                offset_s = ?, offsets_json = ? WHERE host_id = ?""",
                (now, median, _json(offsets), host_id))

    def last_seq(self, host_id):
        """Read only the requested host's pull cursor."""
        with self.lock:
            row = self.db.execute("SELECT last_seq FROM hosts WHERE host_id = ?",
                                  (host_id,)).fetchone()
            return row[0] if row is not None else 0

    def snapshot(self, now, interval):
        with self.lock:
            hosts = {}
            for row in self.db.execute("SELECT * FROM hosts ORDER BY host_id"):
                stale = row["last_ok"] is None or now - row["last_ok"] > 3 * interval
                stale_since = None
                if stale:
                    stale_since = (row["last_ok"] + 3 * interval
                                   if row["last_ok"] is not None else row["stale_since"])
                hosts[row["host_id"]] = {
                    "last_seq": row["last_seq"], "stale": stale, "stale_since": stale_since,
                    "offset_s": row["offset_s"],
                    "sample_fresh": row["latest_sample_ts"] is not None and
                    now - (row["latest_sample_ts"] + (row["offset_s"] or 0)) <= 90,
                    "latest_sample": json.loads(row["latest_sample"])
                    if row["latest_sample"] is not None else None}
            maximum = self.db.execute("SELECT MAX(id) FROM events").fetchone()[0] or 0
            return {"last_id": maximum, "store_id": self.store_id(), "hosts": hosts}

    def events_since(self, since, limit):
        with self.lock:
            return [dict(json.loads(row["body"]), id=row["id"], ts_ingest=row["ts_ingest"])
                    for row in self.db.execute("SELECT id, ts_ingest, body FROM events "
                                               "WHERE id > ? ORDER BY id LIMIT ?", (since, limit))]

    def id_range(self):
        with self.lock:
            row = self.db.execute("SELECT MIN(id), MAX(id) FROM events").fetchone()
            return row[0] or 0, row[1] or 0

    def rollup(self, now):
        with self.lock, self.db:
            for host in self.db.execute("SELECT * FROM hosts").fetchall():
                for res in (60, 900):
                    watermark_key = "rollup_wm_60" if res == 60 else "rollup_wm_900"
                    watermark = host[watermark_key]
                    closed_end = math.floor(now / res) * res
                    if watermark is not None and closed_end - res <= watermark:
                        continue
                    buckets = {}
                    if res == 60:
                        rows = self.db.execute("""SELECT ts_ingest, body FROM events
                            WHERE host_id = ? AND kind = 'host.sample' AND ts_ingest < ?
                            AND (? IS NULL OR ts_ingest >= ? + 60) ORDER BY ts_ingest""",
                            (host["host_id"], closed_end, watermark, watermark))
                    else:
                        rows = self.db.execute("""SELECT * FROM rollups
                            WHERE host_id = ? AND res = 60 AND bucket < ?
                            AND (? IS NULL OR bucket >= ? + 900) ORDER BY bucket""",
                            (host["host_id"], closed_end, watermark, watermark))
                    for row in rows:
                        if res == 60:
                            data = json.loads(row["body"])["data"]
                            sys_data, load = data.get("sys"), data.get("load")
                            values = (sys_data.get("cpu_pct") if isinstance(sys_data, dict) else None,
                                      data.get("mem_used_pct"),
                                      load[0] if isinstance(load, list) and load else None)
                            timestamp, weight = row["ts_ingest"], 1
                        else:
                            values = row["cpu_pct"], row["mem_pct"], row["load1"]
                            timestamp, weight = row["bucket"], row["n"]
                        bucket = math.floor(timestamp / res) * res
                        samples = buckets.setdefault(bucket, [0, [[], [], []]])
                        samples[0] += weight
                        for column, value in zip(samples[1], values):
                            if _number(value):
                                column.append((value, weight))
                    for bucket, (count, columns) in buckets.items():
                        means = [sum(value * (weight / sum(n for _, n in column))
                                     for value, weight in column) if column else None
                                 for column in columns]
                        self.db.execute("INSERT OR IGNORE INTO rollups VALUES (?, ?, ?, ?, ?, ?, ?)",
                                        (host["host_id"], res, bucket, *means, count))
                    self.db.execute("UPDATE hosts SET " + watermark_key + " = ? WHERE host_id = ?",
                                    (closed_end - res, host["host_id"]))

    def prune(self, now):
        with self.lock, self.db:
            self.db.execute("DELETE FROM events WHERE kind = 'host.sample' AND ts_ingest < ?",
                            (now - 86400,))
            self.db.execute("DELETE FROM events WHERE kind != 'host.sample' AND ts_ingest < ?",
                            (now - 30 * 86400,))
            for res, days in ((60, 30), (900, 365)):
                self.db.execute("DELETE FROM rollups WHERE res = ? AND bucket < ?",
                                (res, now - days * 86400))
