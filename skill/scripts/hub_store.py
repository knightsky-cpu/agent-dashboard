"""Private SQLite storage for validated collector envelopes (Python 3.9)."""
from collections import deque
from contextlib import contextmanager
import copy
import hashlib
import importlib.util
import json
import math
import os
import sys
from pathlib import Path
import re
import secrets
import sqlite3
import threading


sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lab_address import _address_free
from deploy_code import collector_code
from snapshot import clean_procs


_account_spec = importlib.util.spec_from_file_location("account_parsers", Path(__file__).resolve().with_name("accounts_feed.py"))
af = importlib.util.module_from_spec(_account_spec)
_account_spec.loader.exec_module(af)


HOST_PATTERN = r"[a-z0-9-]{1,32}"
# A branch name the collector had to hide is not a lane: several would look alike.
LANE_IGNORED = {"main", "master", "trunk", "develop", "dev", "HEAD", "hidden"}
LANE_HOMES = ("linked", "main", "clone")
LANE_LIMIT = 200
# BC4 (owner, 2026-12-11): how far a copy may seem earlier than its original,
# how old a job's starting point may be, and how long a merge waits for its machine.
BC4_COPY_SECONDS = 60
BC4_BASE_AGE = 7 * 86400
BC4_WAIT = 600
LANE_TIPS = 16
EPOCH_PATTERN = r"[0-9a-f]{32}"
SAMPLE_KEYS = {"ok", "cores", "load", "mem_total", "mem_used", "mem_used_pct",
               "mem_note", "procs", "sys"}
COLLECTOR_KINDS = {"handoff", "git.worktrees", "collector.start", "heartbeat", "host.sample", "host.vitals", "proc.start", "proc.exit",
                   "session.start", "session.update", "session.end", "turn.start", "turn.end",
                   "token.usage", "compaction", "adapter.unsupported", "tool.start", "tool.end",
                   "subagent.start", "subagent.stop", "message.send", "approval.wait",
                   "task.create", "task.done", "turn.stop", "accounts.reading", "context.reading"}
ACTIVITY_KINDS = ("tool.start", "tool.end", "turn.start", "turn.end", "turn.stop",
                  "subagent.start", "subagent.stop", "message.send", "approval.wait",
                  "task.create", "task.done", "session.start", "session.end", "handoff", "compaction")
_INTEGER_TOO_LONG = object()
MAX_CONTEXT_WINDOW = 10000000
# Partial indexes exclude the high-volume telemetry before snapshot reads.
ATTENTION_WHERE = """(kind IN ('approval.wait', 'task.done', 'session.end')
    OR (kind = 'turn.stop' AND json_type(body, '$.data.ok') = 'false'))"""
CLOSE_WAIT_WHERE = """kind IN ('tool.start', 'tool.end', 'subagent.start',
    'subagent.stop', 'message.send', 'task.create', 'task.done', 'turn.stop', 'session.end')"""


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
    if form == "outcome":
        return value in ("NO_TOOL_CALL", "ERROR")
    return value in ("manual", "auto")


def _hook_metadata(data, fields, optional=None, agent=True, harnesses=("claude",)):
    if data.get("harness") not in harnesses:
        raise ValueError("invalid hook harness")
    required = dict(fields, session_id="id", hook_pid="pid")
    result = {"harness": data["harness"]}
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


def _worktree_data(data):
    """Strict PW2 boundary: refuse the whole inventory, never truncate/repair."""
    def name(value):
        return (isinstance(value, str) and value != "." and ".." not in value
                and re.fullmatch(r"[A-Za-z0-9._ -]{1,64}", value) is not None)

    def hex_string(value, length):
        return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{%d}" % length, value) is not None

    if not isinstance(data, dict) or set(data) != {"repos"} or not isinstance(data["repos"], list):
        raise ValueError("invalid worktrees")
    if len(data["repos"]) > 40:
        raise ValueError("repo limit")
    result, ids, count, codes = [], set(), 0, 0
    # BC3's fields come all together, on every repo and worktree, or not at all.
    facts = any(isinstance(repo, dict) and "project" in repo for repo in data["repos"])
    # BC4's come the same way, and only with BC3's.
    extra = facts and any(isinstance(repo, dict) and "entered" in repo for repo in data["repos"])
    for repo in data["repos"]:
        fields = ({"repo", "worktrees", "main_head"} | ({"project", "main_codes"} if facts else set())
                  | ({"entered"} if extra else set()))
        if (not isinstance(repo, dict) or set(repo) != fields
                or not name(repo["repo"]) or not isinstance(repo["worktrees"], list)):
            raise ValueError("invalid repo")
        if repo["main_head"] is not None and not hex_string(repo["main_head"], 7):
            raise ValueError("invalid main head")
        if facts:
            if repo["project"] is not None and not hex_string(repo["project"], 12):
                raise ValueError("invalid project")
            trunk = [] if repo["main_codes"] is None else repo["main_codes"]
            if (not isinstance(trunk, list) or not all(hex_string(code, 10) for code in trunk)
                    or len(trunk) > 64 or len(set(trunk)) != len(trunk)):
                raise ValueError("invalid trunk codes")
            codes += len(trunk)
            if extra and repo["entered"] is not None:
                entered = repo["entered"]
                if not isinstance(entered, list) or len(entered) > len(trunk):
                    raise ValueError("invalid entered")
                named = set()
                for item in entered:
                    if (not isinstance(item, list) or len(item) != 4 or not hex_string(item[0], 10)
                            or item[0] not in trunk or item[0] in named or type(item[1]) is not int
                            or not 0 < item[1] < 2 ** 40 or type(item[2]) is not bool or type(item[3]) is not bool):
                        raise ValueError("invalid entered")
                    named.add(item[0])
                codes += len(entered)
            if codes > 400:
                raise ValueError("trunk code limit")
        worktrees = []
        count += len(repo["worktrees"])
        if count > 200:
            raise ValueError("worktree limit")
        for item in repo["worktrees"]:
            fields = ({"id", "name", "kind", "branch", "detached", "missing", "head_mtime", "head"}
                      | ({"code", "work", "active"} if facts else set()) | ({"base"} if extra else set()))
            if (not isinstance(item, dict) or set(item) != fields
                    or not hex_string(item["id"], 12) or item["id"] in ids
                    or not name(item["name"]) or item["kind"] not in ("main", "linked", "clone")
                    or type(item["missing"]) is not bool):
                raise ValueError("invalid worktree")
            if item["head"] is not None and not hex_string(item["head"], 7):
                raise ValueError("invalid head")
            if facts and ((item["code"] is not None and not hex_string(item["code"], 10))
                          or item["work"] not in (None, "new", "in", "ahead", "old")
                          or type(item["active"]) is not bool):
                raise ValueError("invalid git facts")
            if extra and item["base"] is not None and not hex_string(item["base"], 10):
                raise ValueError("invalid base")
            branch, detached, mtime = item["branch"], item["detached"], item["head_mtime"]
            if branch is not None:
                if (not isinstance(branch, str) or re.fullmatch(r"[A-Za-z0-9._/-]{1,120}", branch) is None
                        or branch.startswith("/") or ".." in branch or detached is not None):
                    raise ValueError("invalid branch")
            elif not hex_string(detached, 7):
                raise ValueError("invalid detached head")
            try:
                valid_mtime = mtime is None or (type(mtime) in (int, float) and math.isfinite(mtime))
            except OverflowError:
                valid_mtime = False
            if not valid_mtime:
                raise ValueError("invalid head time")
            ids.add(item["id"])
            worktrees.append(dict(item))
        result.append(dict(repo, worktrees=worktrees))
    return {"repos": result}


def _worktree_links(data):
    groups = data.get("procs")
    if isinstance(groups, list):
        for group in groups:
            if isinstance(group, dict) and "wt" in group:
                value = group["wt"]
                if value is not None and (not isinstance(value, str) or
                        re.fullmatch(r"[0-9a-f]{12}", value) is None):
                    raise ValueError("invalid worktree link")


def _vitals_data(data):
    """Reject a malformed reading atomically; never carry arbitrary text."""
    # Deliberately generous physical/resource ceilings: absolute zero to
    # 10,000 C, 1 GW power, a full day of gateway latency, and one million
    # runnable tasks. These are validation limits, never substituted readings.
    def bounded(low, high):
        return lambda value: _number(value) and low <= value <= high
    temperature = bounded(-273.15, 10000)
    watts = bounded(0, 1000000000)
    latency = bounded(0, 86400000)
    load = bounded(0, 1000000)
    integer = lambda value: _integer(value) and 0 <= value < 2 ** 63
    pct = lambda value: _number(value) and 0 <= value <= 100
    def array(check, cap, exact=False):
        return lambda value: (isinstance(value, list) and
            (len(value) == cap if exact else len(value) <= cap) and all(check(v) for v in value))
    schema = {
        "v": lambda value: type(value) is int and value == 1,
        "cpu": {"pct": pct, "cores": array(pct, 256), "mhz": integer},
        "mem": {"used": integer, "total": integer, "pressure": lambda v: v in ("normal", "warn", "critical"),
                "swap_used": integer, "swap_total": integer},
        "disk": {key: integer for key in ("used", "total", "read_bps", "write_bps")},
        "net": {"rx_bps": integer, "tx_bps": integer},
        "temp": {"cpu_c": temperature, "gpu_c": temperature, "fans_rpm": array(integer, 8)},
        "gpu": {"kind": lambda v: v in ("nvidia", "amd", "none"),
                "util_pct": lambda v: _integer(v) and 0 <= v <= 100,
                "vram_used": integer, "vram_total": integer},
        "power": {"w": watts, "source": lambda v: v in ("gpu", "package", "battery")},
        "battery": {"pct": pct, "charging": lambda v: type(v) is bool},
        "gw_ms": latency, "uptime_s": integer, "load": array(load, 3, exact=True)}
    def check(value, fields):
        if not isinstance(value, dict) or set(value) - set(fields):
            raise ValueError("invalid vitals fields")
        for key, item in value.items():
            if item is None and key != "v":
                continue
            rule = fields[key]
            if isinstance(rule, dict):
                check(item, rule)
            elif not rule(item):
                raise ValueError("invalid vitals value")
    check(data, schema)
    disk = data.get("disk") or {}
    if disk.get("used") is not None and disk.get("total") is not None and disk["used"] > disk["total"]:
        raise ValueError("invalid vitals value")
    return copy.deepcopy(data)


def _data(kind, data, adapter=None):
    if kind == "host.vitals":
        return _vitals_data(data)
    if kind == "git.worktrees":
        if adapter != "sampler":
            raise ValueError("invalid worktree source")
        return _worktree_data(data)

    if not isinstance(data, dict):
        raise ValueError("data must be an object")
    _check_data_keys(data)
    if kind == "context.reading":
        if (adapter != "context-statusline"
                or not {"harness", "session_id", "used_percent"} <= set(data)
                or set(data) - {"harness", "session_id", "used_percent", "window"}
                or data["harness"] != "claude" or not _hook_check(data["session_id"], "id")
                or not _number(data["used_percent"]) or not 0 <= data["used_percent"] <= 100
                or ("window" in data and not _integer(data["window"]))):
            raise ValueError("invalid context metadata")
        result = dict(data)
        if "window" in result and not 1 <= result["window"] <= MAX_CONTEXT_WINDOW:
            del result["window"]
        return result
    hook_adapter = adapter in ("codex-hook", "agy-hook") and kind != "adapter.unsupported"
    shared_kinds = ("tool.start", "tool.end", "subagent.start", "subagent.stop", "turn.stop", "compaction")
    if hook_adapter and (data.get("harness") != adapter[:-5] or kind not in shared_kinds):
        raise ValueError("invalid hook source")
    if kind == "handoff":
        if adapter != "handoff":
            raise ValueError("invalid handoff source")
        if (not {"from_pid", "from_tool", "to", "label"} <= set(data)
                or set(data) - {"from_pid", "from_tool", "to", "label", "from", "declared"}
                or ("from" in data and (not isinstance(data["from"], str)
                    or re.fullmatch(HOST_PATTERN, data["from"]) is None or not _address_free(data["from"])))
                or ("declared" in data and (data["declared"] is not True or "from" not in data))
                or not _integer(data.get("from_pid")) or not 1 <= data["from_pid"] <= 2147483647
                or data.get("from_tool") not in ("claude", "codex", "agy")
                or not isinstance(data.get("to"), str)
                or re.fullmatch(HOST_PATTERN, data["to"]) is None or not _address_free(data["to"])
                or not isinstance(data.get("label"), str)
                or re.fullmatch(r"[A-Za-z0-9 ._:-]{1,64}", data["label"]) is None
                or not _address_free(data["label"])):
            raise ValueError("invalid handoff metadata")
        return dict(data)
    # Observer outcomes and sub-agent types are optional for these harnesses.
    # Rollout compaction retains its earlier window_number schema.
    if (data.get("harness") in ("codex", "agy")
            and kind in shared_kinds
            and (hook_adapter or kind != "compaction" or data.get("harness") != "codex"
                 or "window_number" not in data)):
        fields = {"tool.start": {"tool_name": "name", "tool_use_id": "id"},
                  "tool.end": {"tool_name": "name", "tool_use_id": "id"},
                  "subagent.start": {"agent_id": "id"}, "subagent.stop": {"agent_id": "id"},
                  "turn.stop": {}, "compaction": {"trigger": "trigger"}}[kind]
        optional = {"tool.end": {"ok": "bool"},
                    "subagent.start": {"agent_type": "name", "parent": "id"},
                    "subagent.stop": {"agent_type": "name", "parent": "id"},
                    "turn.stop": {"ok": "bool", "error_type": "outcome"}}.get(kind, {})
        return _hook_metadata(data, fields, optional, agent=False, harnesses=("codex", "agy"))

    def required(fields):
        if any(key not in data or not check(data[key]) for key, check in fields.items()):
            raise ValueError("mistyped required data")
        return {key: data[key] for key in fields}

    string = lambda value: isinstance(value, str)
    codex = lambda value: value == "codex"
    if kind == "accounts.reading":
        return af.clean_account_reading(data)
    elif kind == "heartbeat":
        result = {}
    elif kind == "host.sample":
        _worktree_links(data)
        result = _clean({key: value for key, value in data.items() if key in SAMPLE_KEYS},
                        max_depth=6)
        if len(_json(result).encode("utf-8")) > 65536:
            raise ValueError("sample too large")
        if "procs" in result:
            # Validate the original fields: generic string truncation must not
            # turn a malformed group into an accepted one.
            result["procs"] = _clean(clean_procs(data["procs"]), depth=2, max_depth=6)
        return result
    elif kind == "collector.start":
        result = required({"version": lambda value: isinstance(value, str) and
                           (value in ("unknown", "1") or re.fullmatch(r"[0-9a-f]{12}", value) is not None),
                           "python": string,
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
                           ("collector", "sampler", "claude-register", "codex-rollout", "claude-hook", "codex-hook", "agy-hook",
                            "account-reader", "account-statusline", "handoff", "context-statusline"),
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
        if "observed_at" in data:
            observed = data["observed_at"]
            result["observed_at"] = observed if af.account_number(observed) else None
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
            "data": _data(kind, event.get("data"), adapter=source["adapter"])}


class Store:
    def __init__(self, path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.parent.chmod(0o700)
        self.lock = threading.RLock()
        self.vitals = {}
        # BC4: when the next merge that waits for its machine is due (hub time).
        self._next_wait = 0.0
        self.collector_code = collector_code(Path(__file__).resolve().parent)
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
                CREATE TABLE IF NOT EXISTS latest_accounts (
                    host_id TEXT, provider TEXT, source TEXT, host_seq INTEGER, body TEXT,
                    PRIMARY KEY(host_id, provider, source)
                );
                CREATE TABLE IF NOT EXISTS latest_deploy (
                    host_id TEXT, component TEXT, host_seq INTEGER, body TEXT,
                    PRIMARY KEY(host_id, component)
                );
            """)
            # BC2's state, keyed by branch alone. BC3 keeps its own.
            self.db.execute("DELETE FROM meta WHERE key = 'inferred_chains'")
            columns = {row[1] for row in self.db.execute("PRAGMA table_info(hosts)")}
            for name, form in (("latest_worktrees", "TEXT"), ("latest_worktrees_seq", "INTEGER"),
                               ("latest_worktrees_id", "INTEGER"), ("latest_sample_id", "INTEGER"),
                               ("latest_worktrees_ts", "REAL")):
                if name not in columns:
                    self.db.execute("ALTER TABLE hosts ADD COLUMN " + name + " " + form)
            columns = {row[1] for row in self.db.execute("PRAGMA table_info(rollups)")}
            for name, form in (("busy", "REAL"), ("events", "INTEGER")):
                if name not in columns:
                    self.db.execute("ALTER TABLE rollups ADD COLUMN " + name + " " + form)
            # Legacy rows have no activity data. A partial index lets bounded
            # activity reads skip that history without scanning it first.
            self.db.execute("""CREATE INDEX IF NOT EXISTS rollups_activity
                ON rollups(host_id, res, bucket) WHERE events IS NOT NULL""")
            self.db.execute("CREATE INDEX IF NOT EXISTS events_attention "
                            "ON events(ts_ingest DESC, id DESC) WHERE " + ATTENTION_WHERE)
            self.db.execute("CREATE INDEX IF NOT EXISTS events_handoffs "
                            "ON events(ts_ingest DESC, id DESC) WHERE kind = 'handoff'")
            self.db.execute("""CREATE INDEX IF NOT EXISTS events_wait_closers ON events(
                host_id, json_extract(body, '$.data.harness'),
                json_extract(body, '$.data.session_id'),
                coalesce(json_extract(body, '$.data.agent_id'), ''), id DESC)
                WHERE """ + CLOSE_WAIT_WHERE)
            # Session-wide ends and parent lifecycle events need id-ordered scope
            # lookups independent of the event's own agent_id. Additive indexes
            # also upgrade databases that already have events_wait_closers.
            self.db.execute("""CREATE INDEX IF NOT EXISTS events_wait_scopes ON events(
                host_id, json_extract(body, '$.data.harness'),
                json_extract(body, '$.data.session_id'), id DESC)
                WHERE """ + CLOSE_WAIT_WHERE)
            self.db.execute("""CREATE INDEX IF NOT EXISTS events_wait_parents ON events(
                host_id, json_extract(body, '$.data.harness'),
                coalesce(nullif(json_extract(body, '$.data.parent'), ''),
                         json_extract(body, '$.data.session_id')), id DESC)
                WHERE kind IN ('subagent.start', 'subagent.stop')""")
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
        if event["kind"] == "host.vitals":
            # Reserve a durable id, never a durable sensor payload. The allocator
            # also prevents id reuse after a restart or a history prune.
            row = self.db.execute("SELECT seq FROM sqlite_sequence WHERE name='events'").fetchone()
            event_id = (row[0] if row else 0) + 1
            if row:
                self.db.execute("UPDATE sqlite_sequence SET seq=? WHERE name='events'", (event_id,))
            else:
                self.db.execute("INSERT INTO sqlite_sequence(name, seq) VALUES ('events', ?)", (event_id,))
            self.vitals.setdefault(event["host_id"], deque(maxlen=150)).append(
                dict(event, id=event_id, ts_ingest=now))
            return 1
        return self.db.execute("""
            INSERT OR IGNORE INTO events
                (host_id, epoch, host_seq, kind, ts_host, ts_ingest, provenance, body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (event["host_id"], event["epoch"], event["host_seq"], event["kind"],
              event["ts"], now, event["provenance"],
              _json(event) if serialized is None else serialized)).rowcount

    def _hub_event(self, host_id, header, kind, data, now, provenance="observed"):
        self._insert({"v": 1, "kind": kind, "host_id": host_id, "epoch": header["epoch"],
                      "boot_id": header["boot_id"], "host_seq": None, "ts": now,
                      "mono": None, "provenance": provenance,
                      "source": {"adapter": "hub", "version": "1"}, "data": data}, now)

    @staticmethod
    def _inference_inputs(host):
        if not host["latest_worktrees"]:
            return None
        return sorted((dict(repo, worktrees=sorted(repo["worktrees"], key=lambda w: w["id"]))
                       for repo in json.loads(host["latest_worktrees"])["repos"]), key=_json)

    @staticmethod
    def _lanes(host_id, inventory):
        """Yield (key, lane or None, repo, worktree) for each worktree with BC3's facts.

        The key is the project and the branch. Reports without the facts, from
        an older collector, yield nothing.
        """
        for repo in inventory["repos"]:
            if "project" not in repo or not repo["worktrees"]:
                continue
            project = repo["project"] or "%s %s" % (host_id, repo["worktrees"][0]["id"])
            for tree in repo["worktrees"]:
                branch, lane = tree["branch"], None
                if branch is not None and branch not in LANE_IGNORED:
                    lane = re.sub(r"[^a-z0-9-]", "", branch.rsplit("/", 1)[-1].lower())[:40] or None
                yield "%s\n%s" % (project, branch), lane, repo, tree

    def _load_chains(self):
        saved = self.db.execute("SELECT value FROM meta WHERE key='inferred_chains_2'").fetchone()
        try:
            states = json.loads(saved[0]) if saved else {}
        except ValueError:
            states = {}
        return states if isinstance(states, dict) else {}

    def _chain_step(self, step, *args):
        """Chains are only a drawing: a fault in them must never stop a machine's reports."""
        self.db.execute("SAVEPOINT chains")
        try:
            step(*args)
        except Exception as exc:
            self.db.execute("ROLLBACK TO chains")
            print("chain inference failed:", type(exc).__name__, file=sys.stderr, flush=True)
        finally:
            self.db.execute("RELEASE chains")

    def _save_chains(self, states, before):
        if states != before:
            self.db.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('inferred_chains_2', ?)",
                            (_json(states),))

    def _expire_inferred_chains(self, now, reported=()):
        # Older databases have no inventory receipt timestamp. Recover it from
        # retained history once, or start a bounded upgrade window if pruned.
        self.db.execute("""UPDATE hosts SET latest_worktrees_ts = coalesce(
                (SELECT e.ts_ingest FROM events e WHERE e.host_id=hosts.host_id
                    AND e.epoch=hosts.epoch AND e.host_seq=hosts.latest_worktrees_seq
                    AND e.kind='git.worktrees'), ?)
            WHERE latest_worktrees IS NOT NULL AND latest_worktrees_ts IS NULL""", (now,))
        before = self._load_chains()
        states = {key: dict(state, seen=now) if key in reported else state for key, state in before.items()}
        # A merged lane stays while it is reported and a week longer, so that
        # an old session found again cannot start it again.
        states = {key: state for key, state in states.items()
                  if now - state["seen"] < (7 if state.get("merged") else 1) * 86400}
        self._save_chains(states, before)

    @staticmethod
    def _origin(records):
        """BC4: the machine a piece of work came from, or None (outside the lab, or unclear).

        records: (host, corrected time, made here, sent). A record that was
        put together and sent wins, then one put together; a copy wins over
        neither unless it is more than a minute earlier, which makes it unclear.
        """
        made = [record for record in records if record[2]]
        if not made:
            return None
        best = min([record for record in made if record[3]] or made, key=lambda record: (record[1], record[0]))
        copies = [record[1] for record in records if not record[2]]
        if copies and min(copies) < best[1] - BC4_COPY_SECONDS:
            return None
        return best[0]

    def _infer_handoffs(self, now):
        """BC3: draw build, review and merge from the latest reports of git facts.

        Persist step state with the events in the ingest transaction, so that
        repeated reports and hub restarts cannot replay a step.
        """
        before = self._load_chains()
        self._next_wait = now + 60  # if this pass fails, look again in a minute
        hosts, reports, trunks, lanes, seen, worked, usable = {}, [], {}, {}, {}, {}, set()
        # BC4: each project's trunk records from every machine, on the hub's clock.
        records, bc4, read = {}, {}, set()
        for row in self.db.execute("SELECT * FROM hosts ORDER BY coalesce(latest_worktrees_id, 0), host_id"):
            hosts[row["host_id"]] = row
            if row["latest_worktrees"] is None or (row["latest_worktrees_ts"] or 0) <= now - 86400:
                continue
            for key, lane, repo, tree in self._lanes(row["host_id"], json.loads(row["latest_worktrees"])):
                project = key.split("\n")[0]
                if (repo.get("entered") is not None and repo["main_codes"] is not None
                        and (row["host_id"], id(repo)) not in read):
                    # Only a machine with a trunk and readable records is worth waiting for. The
                    # repo is named with its machine: another machine's may reuse its address.
                    read.add((row["host_id"], id(repo)))
                    trunk, entered, _ = bc4.setdefault(project, {}).setdefault(
                        row["host_id"], (set(), set(), row["latest_worktrees_ts"]))
                    trunk.update(repo["main_codes"])
                    for code, at, made, sent in repo["entered"]:
                        entered.add(code)
                        records.setdefault(project, {}).setdefault(code, []).append(
                            (row["host_id"], at + (row["offset_s"] or 0), made, sent))
                if repo["main_codes"] is not None:
                    trunks.setdefault(project, {}).setdefault(row["host_id"], set()).update(repo["main_codes"])
                usable.add((row["host_id"], project))
                if tree["missing"]:
                    continue
                reports.append(dict(tree, host=row["host_id"], project=project, repo=repo["repo"]))
                if lane is not None:
                    lanes.setdefault(key, (lane, []))[1].append(reports[-1])
                    seen[key] = max(seen.get(key, 0), row["latest_worktrees_ts"])
                    if tree["active"]:
                        worked[key] = max(worked.get(key, 0), row["latest_worktrees_ts"])
        states = {key: dict(state) for key, state in before.items()}
        for key, (lane, holders) in lanes.items():
            state = states.setdefault(key, {"lane": lane, "first": holders[0]["host"], "seen": 0})
            state.setdefault("since", now)
            state["seen"] = max(state["seen"], seen[key])
            if key in worked:
                state["worked"] = max(state.get("worked", 0), worked[key])
        # Settle who is kept before drawing anything, so an evicted lane that
        # comes back with every report cannot be drawn with every report.
        # A job worked on more recently outlasts one that only sits there.
        kept = sorted(states, key=lambda key: (states[key].get("worked", 0), states[key]["seen"], key))[-LANE_LIMIT:]
        states = {key: states[key] for key in sorted(kept)}

        def draw(key, sender, receiver, stage):
            self._hub_event(sender, hosts[sender], "handoff", {
                "to_host": receiver, "label": "%s-%s" % (stage, states[key]["lane"]), "inferred": True,
                "chain": hashlib.sha1(key.encode("utf-8")).hexdigest()[:12],
                "repo": states[key]["repo"]}, now, provenance="inferred")

        def start(key, builder):
            """BC4: the build line starts where the job's starting point was put together."""
            state, project = states[key], key.split("\n")[0]
            holder = next((h for h in reversed(lanes.get(key, (None, []))[1]) if h["host"] == builder), None)
            found = records.get(project, {}).get(holder and holder.get("base"), [])
            origin = self._origin(found)
            if origin is not None and not state.get("borrowed") and min(
                    record[1] for record in found if record[0] == origin and record[2]) >= (
                    state.get("since", now) - BC4_BASE_AGE):
                return origin
            return state["home"]

        def main(key):
            return set().union(*trunks.get(key.split("\n")[0], {}).values())

        def ahead(key, tree):
            return tree["work"] == "ahead" and key.split("\n")[0] in trunks and tree["code"] not in main(key)

        # Builds first, for every lane: a review must know who else is building.
        codes, homes, unsure = {}, {}, {}
        for key, state in states.items():
            project, holders = key.split("\n")[0], lanes.get(key, (None, []))[1]
            begun, merged = state.get("built"), state.get("merged")
            rank = lambda h: LANE_HOMES.index(h["kind"])
            if (state.get("home"), project) in usable:
                state.pop("silent", None)
            # The home is settled by the first link, unless that was drawn from
            # a mere clone, or the job is merged and its home let it go.
            if holders and (not begun or (merged and all(h["host"] != state["home"] for h in holders))
                            or (state["rank"] == rank({"kind": "clone"}) and not merged
                                and not state.get("reviewer") and any(h["kind"] != "clone" for h in holders))):
                if "home" in state and (state["home"], project) not in usable:
                    if now - state.setdefault("silent", now) < 3600:
                        continue  # its home is silent just now
                best = min(holders, key=lambda h: (rank(h), h["host"] != state["first"]))
                state.update(home=best["host"], rank=rank(best))
                state.pop("silent", None)
            # A clone left beside a settled home is a builder's, not the home.
            home = min((h for h in holders if h["host"] == state["home"] and rank(h) <= state["rank"]),
                       default=None, key=lambda h: (rank(h), not h["active"]))
            homes[key], theirs, borrowed = home, set().union(*(
                past.get("tips", ()) for other, past in before.items()
                if other != key and other.split("\n")[0] == project)), False
            if home is not None:
                state["repo"] = home["repo"]
                if home["code"] is None:
                    unsure[key] = {state["ahead"]} if state.get("ahead") else set()
                    continue
                if ahead(key, home) and home["code"] != state.get("ahead"):
                    # A lane cut from another has no work of its own yet. One
                    # under way that takes the other's work in does.
                    borrowed = (not begun or bool(merged)) and (
                        home["code"] in theirs or home["code"] == state.get("borrowed"))
                    state["borrowed" if borrowed else "ahead"] = home["code"]
                    if not borrowed:
                        state["tips"] = (state.get("tips", []) + [home["code"]])[-LANE_TIPS:]
            # The home alone says how far the job is: a builder reports the
            # old base until its work is brought home.
            code = state.get("ahead")
            own = (ahead(key, home) and not borrowed if home is not None
                   else code is not None and code not in main(key))
            active = [h for h in holders if h["active"]]
            outside = [h for h in active if h["host"] != state["home"]]
            cut = home is not None and home["work"] == "new" and code not in main(key)
            ready = own and code != merged if merged else own or cut
            if active and ready and (not begun or merged):
                builder = (outside or active)[-1]["host"]
                draw(key, start(key, builder), builder, "build")
                state.update(built=builder, reviewer=None, merged=None)
            elif (outside and begun == state["home"] and not merged and not state.get("reviewer")
                  and code not in main(key)):
                state["built"] = outside[-1]["host"]
                draw(key, start(key, state["built"]), state["built"], "build")
            codes[key] = ({code} if own else set()) | (
                {h["code"] for h in active if ahead(key, h)} - theirs - {state.get("borrowed")})
        open_lanes = {key for key, state in states.items() if state.get("built") and not state.get("merged")}
        building = {key: found for key, found in codes.items() if key in open_lanes}
        unsure = {key: found for key, found in unsure.items() if key in open_lanes}
        waiting = set()
        for key, found in building.items():
            state, project = states[key], key.split("\n")[0]
            shared = set().union(*(theirs for other, theirs in list(building.items()) + list(unsure.items())
                                   if other != key and other.split("\n")[0] == project))
            copies = [r for r in reports if r["project"] == project and r["branch"] is None and r["active"]
                      and r["code"] in found - shared]
            if copies and not state.get("reviewer"):
                state["reviewer"] = copies[-1]["host"]
                draw(key, state["built"], state["reviewer"], "review")
            having = [host for host, trunk in trunks.get(project, {}).items() if state.get("ahead") in trunk]
            home = homes[key]
            if home is not None and home["code"] == state.get("ahead") and home["work"] in ("in", "new"):
                having.append(state["home"])
            if having:
                # BC4: the merge ends where the trunk first took the job in. Until a
                # machine's records say so, wait a while for one that has not reported it.
                origin = self._origin(records.get(project, {}).get(state["ahead"], []))
                since = state.setdefault("wait_from", now) if origin is None else now
                if origin is None and any(
                        reported < since for trunk, entered, reported in bc4.get(project, {}).values()
                        if state["ahead"] not in trunk or state["ahead"] not in entered):
                    waiting.add(key)
                    if now < state.setdefault("wait", now + BC4_WAIT):
                        continue
                draw(key, state.get("reviewer") or state["built"], origin or (
                    state["home"] if state["home"] in having else having[0]), "merge")
                state["merged"] = state["ahead"]
                waiting.discard(key)
                state.pop("wait", None)
                state.pop("wait_from", None)
        for key, state in states.items():
            # A wait ends with its merge, or when the merge it waited for is gone; a job
            # unsure for a moment keeps its wait, so the ten minutes never start again.
            if key not in waiting and (key in building or state.get("merged") or not state.get("built")):
                state.pop("wait", None)
                state.pop("wait_from", None)
        self._next_wait = min([states[key]["wait"] for key in waiting] or [math.inf])
        self._save_chains(states, before)

    def _deploy_latest(self, event, now):
        data = event["data"]
        if event["kind"] == "collector.start":
            component = "collector"
            body = {"code": data["version"], "python": data["python"],
                    "os": data["os"], "started_at": now}
        elif event["kind"] in ("session.start", "session.update") and data.get("version"):
            component = data["harness"]
            # Deliberately retain no session identity, name, status or process data.
            body = {"version": data["version"], "seen_at": now}
        else:
            return
        self.db.execute("""INSERT INTO latest_deploy (host_id, component, host_seq, body)
            VALUES (?, ?, ?, ?) ON CONFLICT(host_id, component) DO UPDATE SET
            host_seq=excluded.host_seq, body=excluded.body
            WHERE latest_deploy.host_seq < excluded.host_seq""",
            (event["host_id"], component, event["host_seq"], _json(body)))

    def _account_latest(self, event, now):
        if event["kind"] == "accounts.reading":
            data = event["data"]
        elif event["kind"] == "token.usage" and event["data"].get("harness") == "codex":
            meters, unsupported = [], False
            observed = event["data"].get("observed_at")
            for name, part in event["data"].get("rate_limits", {}).items():
                if not (type(part.get("window_minutes")) is int and 1 <= part["window_minutes"] <= 525600):
                    unsupported = True
                    continue
                row = dict(group="codex", label=name, window=part["window_minutes"])
                if "used_percent" in part:
                    if not af.account_number(part["used_percent"], high=100):
                        unsupported = True
                        continue
                    row["used_percent"] = part["used_percent"]
                if "resets_at" in part:
                    if not af.account_number(part["resets_at"]):
                        unsupported = True
                        continue
                    row["resets_at"] = part["resets_at"]
                meters.append(row)
            if (not meters or not af.account_number(observed, low=0.001)
                    or any(row.get("resets_at", now + 1) <= now for row in meters)):
                return
            data = af.clean_account_reading(dict(provider="codex", source="session", account={"state": "unknown"},
                meters=meters, read_at=observed, attempt_at=observed), session=True)
            if unsupported:
                data["error"] = "unsupported"
        else:
            return
        if data["source"] == "session":
            previous = self.db.execute("SELECT body FROM latest_accounts WHERE host_id = ? AND provider = ? AND source = ?",
                (event["host_id"], data["provider"], data["source"])).fetchone()
            if previous is not None and json.loads(previous["body"])["read_at"] >= data["read_at"]:
                return
        self.db.execute("""INSERT INTO latest_accounts (host_id, provider, source, host_seq, body)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(host_id, provider, source) DO UPDATE SET
            host_seq=excluded.host_seq, body=excluded.body
            WHERE excluded.source = 'session' OR excluded.host_seq > latest_accounts.host_seq""",
            (event["host_id"], data["provider"], data["source"], event["host_seq"], _json(data)))

    @contextmanager
    def _ingest_transaction(self, host_id):
        # Memory publication and SQL cursor/id allocation form one transaction.
        with self.lock:
            before = self.vitals.get(host_id)
            before = deque(before, maxlen=150) if before is not None else None
            try:
                with self.db:
                    yield
            except BaseException:
                if before is None:
                    self.vitals.pop(host_id, None)
                else:
                    self.vitals[host_id] = before
                raise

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
                # Oversized optional context windows are omitted even when the
                # bounded integer parser represents them with its sentinel.
                if (event.get("kind") == "context.reading" and isinstance(event.get("data"), dict)
                        and event["data"].get("window") is _INTEGER_TOO_LONG):
                    del event["data"]["window"]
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

        with self._ingest_transaction(host_id):
            self._ensure_host(host_id, now)
            host = self.db.execute("SELECT * FROM hosts WHERE host_id = ?", (host_id,)).fetchone()
            prior_inputs = self._inference_inputs(host)
            changed = host["epoch"] is not None and host["epoch"] != header["epoch"]
            self.db.execute("UPDATE hosts SET epoch = ?, boot_id = ? WHERE host_id = ?",
                            (header["epoch"], header["boot_id"], host_id))
            if changed:
                self.vitals.pop(host_id, None)
                # Keep last-known versions until new readings arrive, but sequence
                # numbers restart with the collector epoch.
                self.db.execute("UPDATE latest_deploy SET host_seq = 0 WHERE host_id = ?", (host_id,))
                self.db.execute("DELETE FROM latest_accounts WHERE host_id = ?", (host_id,))
                self.db.execute("""UPDATE hosts SET last_seq = 0, latest_sample = NULL,
                    latest_sample_seq = NULL, latest_sample_ts = NULL,
                    latest_worktrees = NULL, latest_worktrees_seq = NULL,
                    latest_worktrees_id = NULL, latest_sample_id = NULL, latest_worktrees_ts = NULL WHERE host_id = ?""", (host_id,))
                self._hub_event(host_id, header, "collector.reset",
                                {"old_epoch": host["epoch"], "new_epoch": header["epoch"]}, now)
                if since != 0:
                    return 0, 0, True
            if header["first_seq"] > since + 1:
                self._hub_event(host_id, header, "gap",
                                {"from_seq": since + 1, "to_seq": header["first_seq"] - 1}, now)
                cursor = max(cursor, header["first_seq"] - 1)

            # Keep the epoch cursor monotonic without rejecting older history.
            prior_seq = 0 if changed else host["last_seq"]
            cursor = max(cursor, prior_seq)
            inserted = 0
            inventory_received = False
            for body, serialized, sample in prepared:
                seq = body["host_seq"]
                # Pull cursors survive restarts even though vitals do not.
                if any(event["host_seq"] == seq for event in self.vitals.get(host_id, ())):
                    continue
                if body["kind"] == "host.vitals":
                    if seq <= prior_seq:
                        continue
                    if self.db.execute("SELECT 1 FROM events WHERE host_id=? AND epoch=? AND host_seq=?",
                                       (host_id, body["epoch"], seq)).fetchone():
                        continue
                count = self._insert(body, now, serialized)
                inserted += count
                if count:
                    self._account_latest(body, header["now"])
                    self._deploy_latest(body, now)
                latest_changed = 0
                if count and body["kind"] in ("host.sample", "git.worktrees"):
                    event_id = self.db.execute("SELECT id FROM events WHERE host_id=? AND epoch=? AND host_seq=?",
                                               (host_id, body["epoch"], seq)).fetchone()[0]
                if count and body["kind"] == "host.sample":
                    latest_changed = self.db.execute("""UPDATE hosts SET latest_sample = ?, latest_sample_seq = ?,
                        latest_sample_ts = ?, latest_sample_id = ? WHERE host_id = ? AND
                        (latest_sample_seq IS NULL OR latest_sample_seq < ?)""",
                        (sample, seq, body["ts"], event_id, host_id, seq)).rowcount
                if count and body["kind"] == "git.worktrees":
                    latest_changed = self.db.execute("""UPDATE hosts SET latest_worktrees = ?, latest_worktrees_seq = ?, latest_worktrees_id = ?, latest_worktrees_ts = ?
                        WHERE host_id = ? AND (latest_worktrees_seq IS NULL OR latest_worktrees_seq < ?)""",
                        (_json(body["data"]), seq, event_id, now, host_id, seq)).rowcount
                    inventory_received = inventory_received or bool(latest_changed)
            latest_host = self.db.execute("SELECT * FROM hosts WHERE host_id=?", (host_id,)).fetchone()
            reported = {key for key, _, _, tree in self._lanes(
                host_id, json.loads(latest_host["latest_worktrees"])) if not tree["missing"]} if inventory_received else ()
            self._chain_step(self._expire_inferred_chains, now, reported)
            if self._inference_inputs(latest_host) != prior_inputs or now >= self._next_wait:
                self._chain_step(self._infer_handoffs, now)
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
                    "collector": None, "harness": {},
                    "vitals": copy.deepcopy(list(self.vitals.get(row["host_id"], ()))),
                    "last_seq": row["last_seq"], "stale": stale, "stale_since": stale_since,
                    "offset_s": row["offset_s"],
                    "worktrees": json.loads(row["latest_worktrees"])
                    if row["latest_worktrees"] is not None else None,
                    "sample_fresh": row["latest_sample_ts"] is not None and
                    now - (row["latest_sample_ts"] + (row["offset_s"] or 0)) <= 90,
                    "latest_sample": json.loads(row["latest_sample"])
                    if row["latest_sample"] is not None else None}
            for row in self.db.execute("SELECT host_id, component, body FROM latest_deploy"):
                host = hosts.get(row["host_id"])
                if host is not None:
                    if row["component"] == "collector":
                        host["collector"] = json.loads(row["body"])
                    else:
                        host["harness"][row["component"]] = json.loads(row["body"])
            for row in self.db.execute("SELECT host_id, provider, source, body FROM latest_accounts"):
                if row["host_id"] in hosts:
                    hosts[row["host_id"]].setdefault("accounts", {}).setdefault(row["provider"], {})[
                        row["source"]] = json.loads(row["body"])
            maximum = self.id_range()[1]
            # A chain still open server-side keeps its links up to a week, so a fresh
            # page shows the chain an open page shows (the same week merged chains keep).
            open_chains = sorted({hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]
                                  for key, state in self._load_chains().items() if not state.get("merged")})
            handoffs = [dict(json.loads(row["body"]), id=row["id"], ts_ingest=row["ts_ingest"])
                        for row in self.db.execute(
                            "SELECT id, ts_ingest, body FROM events WHERE kind = 'handoff' "
                            "AND ts_ingest <= ? AND (ts_ingest >= ? OR (ts_ingest >= ? "
                            "AND json_extract(body, '$.data.chain') IN (SELECT value FROM json_each(?)))) "
                            "ORDER BY ts_ingest DESC, id DESC LIMIT 200",
                            (now, now - 86400, now - 7 * 86400, json.dumps(open_chains)))]
            attention = [dict(json.loads(row["body"]), id=row["id"], ts_ingest=row["ts_ingest"])
                         for row in self.db.execute(
                             "SELECT id, ts_ingest, body FROM events WHERE " + ATTENTION_WHERE
                             + " AND ts_ingest >= ? AND ts_ingest <= ? "
                               "ORDER BY ts_ingest DESC, id DESC LIMIT 200", (now - 86400, now))]
            closers = []
            for wait in attention:
                if wait["kind"] != "approval.wait":
                    continue
                data = wait["data"]
                # Same scope as page hook replay: session.end closes every actor;
                # other hooks close their actor (a child session root has no actor
                # id). A child's lifecycle also closes its explicit/enclosing
                # parent root. Both searches are indexed, id-ordered and LIMIT 1.
                actor = "" if data.get("parent") and data.get("agent_id") == data.get("session_id") else data.get("agent_id", "")
                row = self.db.execute("""SELECT id, ts_host FROM events WHERE """
                    + CLOSE_WAIT_WHERE + """ AND provenance = 'observed' AND host_id = ?
                    AND json_extract(body, '$.data.harness') = ?
                    AND json_extract(body, '$.data.session_id') = ?
                    AND (kind = 'session.end' OR
                        CASE WHEN coalesce(json_extract(body, '$.data.parent'), '') != ''
                            AND json_extract(body, '$.data.agent_id') = json_extract(body, '$.data.session_id')
                        THEN '' ELSE coalesce(json_extract(body, '$.data.agent_id'), '') END = ?)
                    AND id > ? AND ts_host >= ? ORDER BY id DESC LIMIT 1""",
                    (wait["host_id"], data.get("harness"), data.get("session_id"),
                     actor, wait["id"], wait["ts"])).fetchone()
                if not actor:
                    parent = self.db.execute("""SELECT id, ts_host FROM events WHERE
                        kind IN ('subagent.start', 'subagent.stop') AND provenance = 'observed' AND host_id = ?
                        AND json_extract(body, '$.data.harness') = ?
                        AND coalesce(nullif(json_extract(body, '$.data.parent'), ''),
                                     json_extract(body, '$.data.session_id')) = ?
                        AND coalesce(json_extract(body, '$.data.agent_id'), '') != ''
                        AND id > ? AND ts_host >= ? ORDER BY id DESC LIMIT 1""",
                        (wait["host_id"], data.get("harness"), data.get("session_id"),
                         wait["id"], wait["ts"])).fetchone()
                    if parent is not None and (row is None or parent["id"] > row["id"]):
                        row = parent
                if row is not None:
                    closers.append({"wait_id": wait["id"], "closer_id": row["id"],
                                    "closer_ts": row["ts_host"]})
            return {"last_id": maximum, "store_id": self.store_id(), "hosts": hosts,
                    "deploy": {"collector_code": self.collector_code},
                    "attention": attention, "attention_closers": closers, "handoffs": handoffs}

    def events_since(self, since, limit):
        with self.lock:
            return [dict(json.loads(row["body"]), id=row["id"], ts_ingest=row["ts_ingest"])
                    for row in self.db.execute("SELECT id, ts_ingest, body FROM events "
                                               "WHERE id > ? ORDER BY id LIMIT ?", (since, limit))]

    def stream_events_since(self, since, limit):
        with self.lock:
            events = self.events_since(since, limit)
            events.extend(copy.deepcopy(event) for series in self.vitals.values()
                          for event in series if event["id"] > since)
            return sorted(events, key=lambda event: event["id"])[:limit]

    def id_range(self):
        with self.lock:
            row = self.db.execute("SELECT MIN(id), MAX(id) FROM events").fetchone()
            ids = [series[0]["id"] for series in self.vitals.values() if series]
            if row[0] is not None:
                ids.append(row[0])
            maxima = [series[-1]["id"] for series in self.vitals.values() if series]
            return min(ids) if ids else 0, max(maxima + [row[1] or 0])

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
                        rows = self.db.execute("""SELECT ts_ingest, kind, body FROM events
                            WHERE host_id = ? AND (kind = 'host.sample' OR kind IN (""" +
                            ",".join("?" for _ in ACTIVITY_KINDS) + """)) AND ts_ingest < ?
                            AND (? IS NULL OR ts_ingest >= ? + 60) ORDER BY ts_ingest""",
                            (host["host_id"], *ACTIVITY_KINDS, closed_end, watermark, watermark))
                    else:
                        rows = self.db.execute("""SELECT * FROM rollups
                            WHERE host_id = ? AND res = 60 AND bucket < ?
                            AND (? IS NULL OR bucket >= ? + 900) ORDER BY bucket""",
                            (host["host_id"], closed_end, watermark, watermark))
                    for row in rows:
                        if res == 60 and row["kind"] == "host.sample":
                            data = json.loads(row["body"])["data"]
                            sys_data, load, procs = data.get("sys"), data.get("load"), data.get("procs")
                            values = (sys_data.get("cpu_pct") if isinstance(sys_data, dict) else None,
                                      data.get("mem_used_pct"),
                                      load[0] if isinstance(load, list) and load else None,
                                      sum(group.get("act") == "busy"
                                          for group in procs) if isinstance(procs, list) else None)
                            timestamp, weight = row["ts_ingest"], 1
                            event_count = 0
                        elif res == 60:
                            values = (None, None, None, None)
                            timestamp, weight, event_count = row["ts_ingest"], 0, 1
                        else:
                            values = row["cpu_pct"], row["mem_pct"], row["load1"], row["busy"]
                            timestamp, weight = row["bucket"], row["n"]
                            event_count = row["events"]
                        bucket = math.floor(timestamp / res) * res
                        samples = buckets.setdefault(bucket, [0, [[], [], [], []], None, False])
                        samples[0] += weight
                        if event_count is None:
                            samples[3] = True
                        if event_count is not None:
                            samples[2] = (samples[2] or 0) + event_count
                        for column, value in zip(samples[1], values):
                            if _number(value):
                                column.append((value, weight))
                    for bucket, (count, columns, event_count, activity_unknown) in buckets.items():
                        means = [sum(value * (weight / sum(n for _, n in column))
                                     for value, weight in column) if column else None
                                 for column in columns]
                        if activity_unknown:
                            # Never publish partial activity from a mix of
                            # migrated legacy minutes and newly measured ones.
                            means[3], event_count = None, None
                        self.db.execute("""INSERT OR IGNORE INTO rollups
                            (host_id, res, bucket, cpu_pct, mem_pct, load1, busy, n, events)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                                        (host["host_id"], res, bucket, *means, count, event_count))
                    self.db.execute("UPDATE hosts SET " + watermark_key + " = ? WHERE host_id = ?",
                                    (closed_end - res, host["host_id"]))

    def activity_rollups(self, since, res, now):
        """Read only closed activity buckets, with indexed bounded work per host."""
        cap = {60: 360, 900: 672}[res]
        closed_end = math.floor(now / res) * res
        if since >= closed_end:
            return {}
        with self.lock:
            hosts = {}
            for host in self.db.execute("SELECT host_id FROM hosts"):
                buckets = [list(row) for row in self.db.execute("""
                    SELECT bucket, busy, events FROM rollups
                    WHERE host_id = ? AND res = ? AND bucket >= ? AND bucket < ?
                    AND events IS NOT NULL ORDER BY bucket LIMIT ?
                """, (host["host_id"], res, since, closed_end, cap))]
                if buckets:
                    hosts[host["host_id"]] = buckets
            return hosts

    def prune(self, now):
        with self.lock, self.db:
            self._chain_step(self._expire_inferred_chains, now)
            # Match the 30-day non-sample history retention. Removed hosts and
            # hosts stale beyond that age no longer own ephemeral sensor rings.
            retained = {row["host_id"] for row in self.db.execute(
                "SELECT host_id FROM hosts WHERE COALESCE(last_ok, stale_since) >= ?",
                (now - 30 * 86400,))}
            for host_id in list(self.vitals):
                if host_id not in retained:
                    del self.vitals[host_id]
            self.db.execute("DELETE FROM events WHERE kind = 'host.sample' AND ts_ingest < ?",
                            (now - 86400,))
            self.db.execute("DELETE FROM events WHERE kind != 'host.sample' AND ts_ingest < ?",
                            (now - 30 * 86400,))
            for res, days in ((60, 30), (900, 365)):
                self.db.execute("DELETE FROM rollups WHERE res = ? AND bucket < ?",
                                (res, now - days * 86400))
