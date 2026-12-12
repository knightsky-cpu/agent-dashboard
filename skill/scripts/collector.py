#!/usr/bin/env python3
"""Local event spool and read-only pull protocol. Real readers are injected."""
from contextlib import ExitStack
import fcntl
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import re
import secrets
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata


sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lab_address import _address_free
from deploy_code import collector_code

USER_NAMES = {os.path.basename(home) for home in
              (os.path.expanduser("~"), os.path.realpath(os.path.expanduser("~")))}


# Keep identical to probe._label: that probe also runs as standalone source.
def _label(value, tool):
    return value if (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9 ._:-]{1,64}", value)
                     and _address_free(value) and _private_string_safe(value)) else tool


_accounts_spec = importlib.util.spec_from_file_location("account_reader", Path(__file__).resolve().with_name("account_reader.py"))
ar = importlib.util.module_from_spec(_accounts_spec)
_accounts_spec.loader.exec_module(ar)


# The sole privacy exception is exact event/path plus exact wire-mask syntax.
PRIVACY_EXCEPTIONS = {("accounts.reading", ("account", "email_masked")): ar.af.MASK_RE}


def _has_email(value):
    # Splitting once per delimiter bounds work even for long @ runs or tokens
    # with no @. Searching an unanchored greedy pattern can be quadratic/cubic.
    for token in value.split():
        parts = token.split("@")
        for before, after in zip(parts, parts[1:]):
            dot = after.find(".", 1)
            if before and dot >= 1 and len(after) - dot - 1 >= 2:
                return True
    return False


def _privacy_comparison(value):
    visible = "".join(char for char in value if unicodedata.category(char) != "Cf")
    return unicodedata.normalize("NFKC", unicodedata.normalize("NFKC", visible).casefold())


def _private_string_safe(value):
    compared = _privacy_comparison(value)
    # Username-only equivalence: Turkish dotted/dotless I also match ASCII i.
    name_comparison = lambda text: text.replace("\u0131", "i").replace("i\u0307", "i")
    named = name_comparison(compared)
    return (_address_free(compared) and not _has_email(compared) and not any(
        name and re.search(r"(?<!\w)" + re.escape(name) + r"(?!\w)", named)
        for name in (name_comparison(_privacy_comparison(name)) for name in USER_NAMES)))


def _privacy_data(kind, data):
    """Backstop every data string, including future fields and dictionary keys."""
    def walk(value, path=(), tool=""):
        if isinstance(value, str):
            exception = PRIVACY_EXCEPTIONS.get((kind, path))
            if exception is not None and exception.fullmatch(value):
                return value
            if _private_string_safe(value):
                return value
            if kind == "git.worktrees" and path and path[-1] == "branch":
                return "hidden" if _private_string_safe("hidden") else ""
            return tool if path and path[-1] == "label" else ""
        if isinstance(value, dict):
            candidate = value.get("tool", value.get("tool_name", tool))
            tool = candidate if isinstance(candidate, str) and _private_string_safe(candidate) else ""
            return {key: walk(item, path + (key,), tool) for key, item in value.items()
                    if not isinstance(key, str) or _private_string_safe(key)}
        if isinstance(value, (list, tuple)):
            if kind == "git.worktrees" and path == ("repos",):
                # A previous pass can remove identity keys; final validation
                # refuses that shape after filtering, without indexing it here.
                value = [repo for repo in value if _private_string_safe(repo.get("repo", ""))]
            elif kind == "git.worktrees" and len(path) == 3 and path[-1] == "worktrees":
                value = [item for item in value if _private_string_safe(item.get("name", ""))
                         and (item.get("branch") is None or _private_string_safe(item["branch"])
                              or _private_string_safe("hidden"))]
            return [walk(item, path + (index,), tool) for index, item in enumerate(value)]
        return value
    return walk(data)


class EventRefused(ValueError):
    """Pre-write privacy or validity refusal; inbox readers consume this line."""


DEFAULT_CONFIG = {"sample_interval": 5, "adapter_interval": 2, "vitals_interval": 10,
                  "max_segment_bytes": 20971520, "max_segments": 5, "accounts_enabled": False,
                  "codex_limits_enabled": False}
DATA_KEYS = {
    "context.reading": {"harness", "session_id", "used_percent", "window"},
    "handoff": {"from_pid", "from_tool", "to", "label", "from", "declared"},
    "accounts.reading": {"provider", "source", "account", "meters", "read_at", "attempt_at", "error"},
    "collector.start": {"version", "python", "os"},
    "heartbeat": set(),
    "git.worktrees": {"repos"},
    "host.sample": {"ok", "cores", "load", "mem_total", "mem_used", "mem_used_pct", "mem_note", "procs", "sys"},
    "host.vitals": {"v", "cpu", "mem", "disk", "net", "temp", "gpu", "power", "battery", "gw_ms", "uptime_s", "load"},
    "proc.start": {"pid", "start", "tool", "label"},
    "proc.exit": {"pid", "start", "tool", "label"},
    "session.start": {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"},
    "session.update": {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"},
    "session.end": {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"},
    "turn.start": {"harness", "session_id", "turn_id"},
    "turn.end": {"harness", "session_id", "turn_id", "duration_ms"},
    "token.usage": {"harness", "session_id", "total_tokens", "input_tokens", "output_tokens", "context_window", "last_input_tokens", "rate_limits", "observed_at"},
    "compaction": {"harness", "session_id", "window_number"},
    "adapter.unsupported": {"adapter", "reason"},
}
HOOK_FIELDS = {
    "tool.start": {"tool_name": "name", "tool_use_id": "id"},
    "tool.end": {"tool_name": "name", "tool_use_id": "id", "ok": "bool"},
    "subagent.start": {"agent_id": "id", "agent_type": "name"},
    "subagent.stop": {"agent_id": "id", "agent_type": "name"},
    "message.send": {"tool_use_id": "id", "recipient": "recipient"},
    "approval.wait": {}, "task.create": {"task_id": "id"}, "task.done": {"task_id": "id"},
    "turn.stop": {"ok": "bool"}, "compaction": {"trigger": "trigger"},
}
SHARED_HOOK_FIELDS = {
    "tool.start": {"tool_name": "name", "tool_use_id": "id"},
    "tool.end": {"tool_name": "name", "tool_use_id": "id"},
    "subagent.start": {"agent_id": "id"}, "subagent.stop": {"agent_id": "id"},
    "compaction": {"trigger": "trigger"}, "turn.stop": {},
}
SHARED_HOOK_OPTIONAL = {
    "tool.end": {"ok": "bool"},
    "subagent.start": {"agent_type": "name", "parent": "id"},
    "subagent.stop": {"agent_type": "name", "parent": "id"},
    "turn.stop": {"ok": "bool", "error_type": "outcome"},
}
for _kind, _fields in HOOK_FIELDS.items():
    DATA_KEYS.setdefault(_kind, set()).update(
        {"harness", "session_id", "hook_pid", "lab"} | set(_fields))
    if _kind != "compaction":
        DATA_KEYS[_kind].add("agent_id")
for _kind, _key in (("tool.end", "duration_ms"), ("approval.wait", "tool_name"),
                    ("task.create", "teammate_name"), ("task.done", "teammate_name"),
                    ("turn.stop", "error_type")):
    DATA_KEYS[_kind].add(_key)
for _kind in ("subagent.start", "subagent.stop"):
    DATA_KEYS[_kind].add("parent")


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
        return type(value) in (int, float) and 0 <= value <= 86400000 and math.isfinite(value)
    if form == "outcome":
        return value in ("NO_TOOL_CALL", "ERROR")
    return value in ("manual", "auto")


def _handoff_data(data):
    if (not isinstance(data, dict) or not {"from_pid", "from_tool", "to", "label"} <= set(data)
            or set(data) - DATA_KEYS["handoff"]
            or ("from" in data and (not isinstance(data["from"], str)
                or re.fullmatch(r"[a-z0-9-]{1,32}", data["from"]) is None
                or not _address_free(data["from"])))
            or ("declared" in data and (data["declared"] is not True or "from" not in data))
            or not _hook_check(data.get("from_pid"), "pid")
            or data.get("from_tool") not in ("claude", "codex", "agy")
            or not isinstance(data.get("to"), str)
            or re.fullmatch(r"[a-z0-9-]{1,32}", data["to"]) is None
            or not _address_free(data["to"])
            or not _hook_check(data.get("label"), "name")):
        raise ValueError("invalid handoff metadata")
    return dict(data)


def _hook_data(kind, data):
    if not isinstance(data, dict) or data.get("harness") not in ("claude", "codex", "agy"):
        raise ValueError("invalid hook data")
    harness = data["harness"]
    if harness == "claude":
        fields = dict(HOOK_FIELDS[kind])
        optional = {} if kind == "compaction" else {"agent_id": "id"}
        optional.update({"tool.end": {"duration_ms": "duration"}, "approval.wait": {"tool_name": "name"},
                         "task.create": {"teammate_name": "name"}, "task.done": {"teammate_name": "name"},
                         "turn.stop": {"error_type": "error"}}.get(kind, {}))
    else:
        if kind not in SHARED_HOOK_FIELDS:
            raise ValueError("invalid hook kind")
        fields = dict(SHARED_HOOK_FIELDS[kind])
        optional = SHARED_HOOK_OPTIONAL.get(kind, {})
    fields.update(session_id="id", hook_pid="pid")
    result = {"harness": harness}
    for key, form in fields.items():
        if not _hook_check(data.get(key), form):
            raise ValueError("invalid hook metadata")
        result[key] = data[key]
    for key, form in optional.items():
        if key in data and _hook_check(data[key], form):
            result[key] = data[key]
    lab = data.get("lab")
    if isinstance(lab, dict):
        cleaned = {key: lab[key] for key in ("agent_id", "role", "task_id", "parent")
                   if key in lab and _hook_check(lab[key], "name" if key == "role" else "id")}
        if cleaned:
            result["lab"] = cleaned
    return result


def _cap_strings(value):
    if isinstance(value, str):
        return value[:200].rstrip() if len(value) > 200 else value
    if isinstance(value, dict):
        return {_cap_strings(key): _cap_strings(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_cap_strings(item) for item in value]
    return value


def _string_keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise ValueError("non-string dictionary key")
            _string_keys(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _string_keys(item)


def _depth(value):
    if isinstance(value, dict):
        return 1 + max((_depth(item) for item in value.values()), default=0)
    if isinstance(value, (list, tuple)):
        return 1 + max((_depth(item) for item in value), default=0)
    return 0


def _worktree_data(data):
    """Validate the original PW2 shape before emit applies the privacy filter."""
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


def _finite_number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


MAX_CONTEXT_WINDOW = 10000000


def _context_data(data):
    if (not isinstance(data, dict) or not {"harness", "session_id", "used_percent"} <= set(data)
            or set(data) - DATA_KEYS["context.reading"] or data["harness"] != "claude"
            or not _hook_check(data["session_id"], "id")
            or not _finite_number(data["used_percent"]) or not 0 <= data["used_percent"] <= 100
            or ("window" in data and type(data["window"]) is not int)):
        raise ValueError("invalid context metadata")
    result = dict(data)
    if "window" in result and not 1 <= result["window"] <= MAX_CONTEXT_WINDOW:
        del result["window"]
    return result


def _clean_data(kind, data, adapter=None):
    if not isinstance(data, dict):
        raise ValueError("invalid event data")
    if kind == "context.reading":
        if adapter != "context-statusline":
            raise ValueError("invalid context source")
        return _context_data(data)
    if adapter in ("codex-hook", "agy-hook") and kind != "adapter.unsupported":
        if data.get("harness") != adapter[:-5]:
            raise ValueError("invalid hook source")
        return _hook_data(kind, data)
    if kind == "handoff":
        if adapter != "handoff":
            raise ValueError("invalid handoff source")
        return _handoff_data(data)
    if kind == "host.vitals":
        return _vitals_data(data)
    if kind == "accounts.reading":
        return ar.af.clean_account_reading(data)
    if kind == "git.worktrees":
        if adapter != "sampler":
            raise ValueError("invalid worktree source")
        return _worktree_data(data)
    if kind == "host.sample":
        _worktree_links(data)
    if kind in HOOK_FIELDS and (kind != "compaction" or data.get("harness") != "codex"
                               or "window_number" not in data):
        return _hook_data(kind, data)
    if kind == "adapter.unsupported" and data.get("reason") not in (
            "missing or mistyped field", "first line not session_meta", "line too long"):
        raise ValueError("invalid unsupported reason")
    keys = DATA_KEYS[kind]
    if kind == "compaction":
        keys = {"harness", "session_id", "window_number"}
    if kind.startswith("session.") and data.get("harness") == "codex":
        keys = {"harness", "session_id", "version"}
    cleaned = {key: value for key, value in data.items() if key in keys}
    if kind in ("proc.start", "proc.exit") and "label" in cleaned:
        tool = cleaned.get("tool")
        tool = tool if tool in ("claude", "codex", "agy") else "agent"
        cleaned["label"] = _label(cleaned.get("label"), tool)
    numeric = {"token.usage": {"total_tokens", "input_tokens", "output_tokens", "context_window",
                              "last_input_tokens", "observed_at"},
               "turn.end": {"duration_ms"}, "compaction": {"window_number"}}
    fields = {"pid"} if kind.startswith("session.") else numeric.get(kind, set())
    for key in fields:
        if key in cleaned and not _finite_number(cleaned[key]):
            if key != "observed_at" or cleaned[key] is not None:
                cleaned.pop(key)
    if kind.startswith(("session.", "turn.")) or kind in ("token.usage", "compaction"):
        if cleaned.get("harness") not in ("claude", "codex", "agy"):
            raise ValueError("invalid session harness")
        for key in ("session_id", "turn_id"):
            if key in cleaned and not _hook_check(cleaned[key], "id"):
                raise ValueError("invalid session identifier")
        for key in ("proc_start", "version", "name", "status", "kind", "entrypoint"):
            if key in cleaned:
                form = "id" if key in ("proc_start", "version") else "name"
                if not _hook_check(cleaned[key], form):
                    cleaned[key] = ""
    if kind == "token.usage" and type(cleaned.get("last_input_tokens")) is not int:
        cleaned.pop("last_input_tokens", None)
    if kind == "token.usage":
        observed = cleaned.get("observed_at")
        try:
            valid_observed = observed is None or (type(observed) in (int, float) and math.isfinite(observed))
        except OverflowError:
            valid_observed = False
        if not valid_observed:
            cleaned.pop("observed_at", None)
    if kind == "token.usage" and "rate_limits" in cleaned:
        limits = cleaned["rate_limits"]
        cleaned["rate_limits"] = {
            name: {key: value for key, value in part.items()
                   if key in {"used_percent", "window_minutes", "resets_at"} and _finite_number(value)}
            for name, part in limits.items()
            if name in {"primary", "secondary"} and isinstance(part, dict)
        } if isinstance(limits, dict) else {}
    return cleaned


def _vitals_data(data):
    """Closed, numeric-only MV1 schema. Invalid fields never reach the spool."""
    if not isinstance(data, dict):
        raise ValueError("invalid vitals")

    # Inclusive physical ceilings, deliberately above plausible machines:
    # bytes and B/s 2**60; MHz 20,000; C -50..150; fans 30,000 RPM;
    # watts 5,000; gateway 60,000 ms; uptime 100 Julian years; load 10,000.
    def number(value, maximum, integer=False, minimum=0):
        return (_finite_number(value) and minimum <= value <= maximum and
                (not integer or type(value) is int))

    integer = lambda x: number(x, 2**60, integer=True)
    percent = lambda x: number(x, 100)
    temperature = lambda x: number(x, 150, minimum=-50)
    def array(value, cap, check, exact=False):
        return (isinstance(value, list) and (len(value) == cap if exact else len(value) <= cap)
                and all(check(item) for item in value))

    schema = {
        "cpu": {"pct": percent, "cores": lambda x: array(x, 256, percent), "mhz": lambda x: number(x, 20000, integer=True)},
        "mem": dict.fromkeys(("used", "total", "swap_used", "swap_total"), integer),
        "disk": dict.fromkeys(("used", "total", "read_bps", "write_bps"), integer),
        "net": dict.fromkeys(("rx_bps", "tx_bps"), integer),
        "temp": {"cpu_c": temperature, "gpu_c": temperature, "fans_rpm": lambda x: array(x, 8, lambda n: number(n, 30000, integer=True))},
        "gpu": {"kind": lambda x: x in ("nvidia", "amd", "none"),
                "util_pct": lambda x: integer(x) and x <= 100, "vram_used": integer, "vram_total": integer},
        "power": {"w": lambda x: number(x, 5000), "source": lambda x: x in ("gpu", "package", "battery")},
        "battery": {"pct": percent, "charging": lambda x: type(x) is bool},
    }
    schema["mem"]["pressure"] = lambda x: x in ("normal", "warn", "critical")
    result = {}
    for key, value in data.items():
        if key == "v":
            if type(value) is int and value == 1:
                result[key] = value
        elif key in schema:
            if value is None:
                result[key] = None
            elif isinstance(value, dict):
                result[key] = {k: v for k, v in value.items() if k in schema[key]
                               and (v is None or schema[key][k](v))}
        elif key in ("gw_ms", "uptime_s", "load"):
            check = {"gw_ms": lambda x: number(x, 60000), "uptime_s": lambda x: number(x, 3155760000, integer=True),
                     "load": lambda x: array(x, 3, lambda n: number(n, 10000), exact=True)}[key]
            if value is None or check(value):
                result[key] = value
    return result


def _validate_filtered_data(kind, data):
    """Refuse lost structural fields before reserving an event sequence.

    Display strings may be empty. Required identifiers, types and enums must
    still satisfy the hub boundary; fabricating identities would be misleading.
    """
    if kind == "context.reading":
        _context_data(data)
        return
    if kind == "handoff":
        _handoff_data(data)
        return
    if kind == "git.worktrees":
        _worktree_data({"repos": data.get("repos")})
        return
    if kind == "accounts.reading":
        ar.af.clean_account_reading(data)
        return
    if kind == "host.sample":
        _worktree_links(data)
        if _depth(data) > 6 or len(_json_line(data).rstrip("\n").encode("utf-8")) > 65536:
            raise ValueError("sample limit exceeded")
        return
    if kind == "host.vitals":
        known = {key: value for key, value in data.items() if key in DATA_KEYS[kind]}
        if _vitals_data(known) != known:
            raise ValueError("private vitals metadata")
        return
    if kind in HOOK_FIELDS and (kind != "compaction" or data.get("harness") != "codex"
                               or "window_number" not in data):
        _hook_data(kind, data)
        return

    string = lambda value: isinstance(value, str)
    integer = lambda value: type(value) is int
    codex = lambda value: value == "codex"
    fields = {}
    if kind == "collector.start":
        fields = {"version": lambda value: isinstance(value, str) and
                  (value in ("unknown", "1") or re.fullmatch(r"[0-9a-f]{12}", value) is not None),
                  "python": string, "os": lambda value: value in ("Linux", "Darwin")}
    elif kind in ("proc.start", "proc.exit"):
        fields = {"pid": integer, "start": _finite_number, "label": string,
                  "tool": lambda value: value in ("claude", "codex", "agy")}
    elif kind.startswith("session."):
        if data.get("harness") == "claude":
            fields = {"pid": integer}
        elif kind == "session.start":
            fields = {"harness": codex, "session_id": string, "version": string}
        else:
            raise ValueError("unsupported session harness")
    elif kind in ("turn.start", "turn.end"):
        fields = {"harness": codex, "session_id": string, "turn_id": string}
        if kind == "turn.end":
            fields["duration_ms"] = integer
    elif kind == "compaction":
        fields = {"harness": codex, "session_id": string, "window_number": integer}
    elif kind == "adapter.unsupported":
        fields = {"adapter": lambda value: value in ("collector", "sampler", "claude-register", "codex-rollout",
                  "claude-hook", "codex-hook", "agy-hook", "account-reader", "account-statusline", "handoff", "context-statusline"),
                  "reason": lambda value: value in ("missing or mistyped field", "first line not session_meta", "line too long")}
    if any(key not in data or not check(data[key]) for key, check in fields.items()):
        raise ValueError("invalid filtered event metadata")


def _json_line(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n"


def _reject_constant(value):
    raise ValueError("non-finite number")


def _valid_boot_id(value):
    if not isinstance(value, str) or len(value) > 64:
        return False
    try:
        value.encode("utf-8")
    except UnicodeError:
        return False
    return True


def _validate_state(state):
    if (not isinstance(state, dict)
            or not isinstance(state.get("epoch"), str)
            or re.fullmatch(r"[0-9a-f]{32}", state["epoch"]) is None
            or not _valid_boot_id(state.get("boot_id"))
            or type(state.get("host_seq")) is not int or state["host_seq"] < 0
            or any(not isinstance(state.get(key), dict) for key in ("claude", "codex", "procs"))):
        raise ValueError("invalid state")
    if "inbox_refused" in state:
        refused = state["inbox_refused"]
        if (not isinstance(refused, dict) or any(
                not isinstance(key, str) or type(count) is not int or count < 0
                for key, count in refused.items())):
            raise ValueError("invalid refusal state")
    claude = {}
    for name, entry in state["claude"].items():
        if (not isinstance(entry, dict) or entry.get("harness") != "claude"
                or not _hook_check(entry.get("session_id"), "id")
                or not _hook_check(entry.get("pid"), "pid")
                or name != "%s:%s" % (entry["pid"], entry["session_id"])):
            continue
        cleaned = _clean_data("session.start", entry)
        for key in ("version", "status", "name"):
            cleaned.setdefault(key, "")
        claude[name] = cleaned
    state["claude"] = claude
    codex = {}
    for name, entry in state["codex"].items():
        if not _valid_codex_state(entry):
            continue
        entry = dict(entry)
        if entry["session_id"] is not None and not _hook_check(entry["session_id"], "id"):
            continue
        if not _hook_check(entry["version"], "id"):
            entry["version"] = ""
        if entry["unsupported"] not in (False, "missing or mistyped field", "first line not session_meta", "line too long"):
            entry["unsupported"] = "missing or mistyped field"
        pending = entry["pending_usage"]
        if pending is not None:
            if (pending.get("harness") != "codex" or pending.get("session_id") != entry["session_id"]
                    or not _hook_check(pending.get("session_id"), "id")):
                entry["pending_usage"] = None
            else:
                cleaned = _clean_data("token.usage", dict(pending, observed_at=pending.get("_observed_at")))
                cleaned["_observed_at"] = cleaned.pop("observed_at", None)
                entry["pending_usage"] = cleaned
        codex[name] = entry
    state["codex"] = codex
    state["procs"] = {name: _clean_data("proc.start", dict(entry, label=entry.get("label", entry["tool"])))
                      for name, entry in state["procs"].items() if isinstance(entry, dict)
                      and _hook_check(entry.get("pid"), "pid") and _finite_number(entry.get("start"))
                      and entry.get("tool") in ("claude", "codex", "agy")}
    for harness in ("claude", "codex", "agy"):
        key = harness + "_hooks"
        if key in state:
            if not isinstance(state[key], dict):
                raise ValueError("invalid hook state")
            state[key] = {name: entry for name, entry in state[key].items()
                          if _valid_hook_state(name, entry, harness)}
    for key, source_name in (("accounts_inbox", _accounts_source_name), ("handoff_inbox", _handoff_source_name),
                             ("context_inbox", _context_source_name)):
        if key not in state:
            continue
        if not isinstance(state[key], dict):
            raise ValueError("invalid hook state")
        state[key] = {name: entry for name, entry in state[key].items()
                      if _valid_hook_state(name, entry, source_name=source_name)}
    return state


def _valid_hook_state(name, entry, harness="claude", source_name=None):
    # Keep quiet_since for K1 state compatibility; only in-process monotonic
    # observations age incomplete tails. A restart starts the quiet wait again.
    return ((source_name(name) if source_name else _hook_source_name(name, harness)) is not None
            and isinstance(entry, dict) and set(entry) == {"offset", "dev", "ino", "size", "mtime_ns", "quiet_since"}
            and all(type(entry[key]) is int and entry[key] >= 0
                    for key in ("offset", "dev", "ino", "size", "mtime_ns"))
            and type(entry["quiet_since"]) in (int, float)
            and 0 <= entry["quiet_since"] <= 10 ** 12
            and math.isfinite(entry["quiet_since"]))


def _hook_source_name(name, harness="claude"):
    if not isinstance(name, str):
        return None
    source = re.sub(r"^\.draining-[0-9a-f]{16}-", "", name)
    prefix = harness + "-"
    if (source.startswith(prefix) and source.endswith(".jsonl")
            and _hook_check(source[len(prefix):-6], "id")):
        return source
    return None


def _accounts_source_name(name):
    if not isinstance(name, str):
        return None
    source = re.sub(r"^\.draining-[0-9a-f]{16}-", "", name)
    return source if source in ("accounts-claude.jsonl", "accounts-agy.jsonl", "accounts-codex.jsonl") else None


def _handoff_source_name(name):
    if not isinstance(name, str):
        return None
    source = re.sub(r"^\.draining-[0-9a-f]{16}-", "", name)
    return source if source == "handoff.jsonl" else None


def _context_source_name(name):
    if not isinstance(name, str):
        return None
    source = re.sub(r"^\.draining-[0-9a-f]{16}-", "", name)
    return source if source == "context-claude.jsonl" else None


def _valid_codex_state(entry):
    keys = {"offset", "session_id", "version", "unsupported", "last_usage_ts", "pending_usage"}
    return (isinstance(entry, dict) and set(entry) == keys
            and type(entry["offset"]) is int and entry["offset"] >= 0
            and (entry["session_id"] is None or isinstance(entry["session_id"], str))
            and isinstance(entry["version"], str)
            and (entry["unsupported"] is False or isinstance(entry["unsupported"], str))
            and (entry["last_usage_ts"] is None or type(entry["last_usage_ts"]) in (int, float))
            and (entry["pending_usage"] is None or isinstance(entry["pending_usage"], dict)))


def _load_json(path):
    with open(path, "rb") as stream:
        return json.load(stream, parse_constant=_reject_constant)


def _segments(folder):
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return []
    found = []
    for name in names:
        match = re.fullmatch(r"seg-([0-9]{12,})\.jsonl", name)
        if match:
            found.append((int(match[1]), Path(folder) / name))
    return sorted(found)


def _events(stream):
    for line in stream:
        if not line.endswith(b"\n"):
            continue
        try:
            event = json.loads(line, parse_constant=_reject_constant)
            if not _finite_values(event):
                continue
            _json_line(event).encode("utf-8")
        except (ValueError, UnicodeError, RecursionError):
            continue
        if isinstance(event, dict) and type(event.get("host_seq")) is int:
            yield event


def _finite_values(value):
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, float):
            if not math.isfinite(item):
                return False
        elif isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
    return True


class Spool:
    def __init__(self, home, boot_id_value):
        self.home = Path(home)
        self.folder = self.home / "spool"
        self._lock = None
        self._damaged = False
        self.account_reader = None
        for folder in (self.home, self.folder):
            os.makedirs(folder, exist_ok=True)
            os.chmod(folder, 0o700)
        self._lock = os.open(self.home / "lock", os.O_RDWR | os.O_CREAT, 0o600)
        try:
            try:
                fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("already running") from None
            config = _load_json(self.home / "config.json")
            if not isinstance(config, dict):
                raise ValueError("invalid config")
            self.config = dict(DEFAULT_CONFIG, **config)
            if any(type(self.config[key]) is not bool for key in ("accounts_enabled", "codex_limits_enabled")):
                raise ValueError("invalid accounts flag")
            host_id = self.config.get("host_id")
            if not isinstance(host_id, str) or re.fullmatch(r"[a-z0-9-]{1,32}", host_id) is None:
                raise ValueError("invalid host_id")
            if not _valid_boot_id(boot_id_value):
                raise ValueError("invalid boot_id")
            for key in ("max_segments", "max_segment_bytes"):
                if type(self.config[key]) is not int or self.config[key] < 1:
                    raise ValueError("invalid config limit")
            interval = self.config["adapter_interval"]
            if (type(interval) not in (int, float) or not 1 <= interval <= 3600
                    or not math.isfinite(interval)):
                raise ValueError("invalid adapter_interval")
            interval = self.config["sample_interval"]
            if type(interval) not in (int, float) or not 1 <= interval <= 3600 or not math.isfinite(interval):
                raise ValueError("invalid config limit")
            interval = self.config["vitals_interval"]
            if not _finite_number(interval) or not 1 <= interval <= 60:
                raise ValueError("invalid vitals_interval")
            state_path = self.home / "state.json"
            try:
                self.state = _validate_state(_load_json(state_path))
            except FileNotFoundError:
                self.state = {"epoch": secrets.token_hex(16), "boot_id": "", "host_seq": 0,
                              "claude": {}, "codex": {}, "procs": {}}
                for _, path in _segments(self.folder):
                    path.unlink()
            except (OSError, ValueError, UnicodeError, RecursionError):
                raise RuntimeError("state unreadable") from None
            segments = _segments(self.folder)
            if segments:
                with open(segments[-1][1], "r+b") as stream:
                    content = stream.read()
                    stream.truncate(content.rfind(b"\n") + 1)
            for _, path in segments:
                with open(path, "rb") as stream:
                    for event in _events(stream):
                        self.state["host_seq"] = max(self.state["host_seq"], event["host_seq"])
            self.state["boot_id"] = boot_id_value
            self.save_state()
        except BaseException:
            self.close()
            raise

    def save_state(self):
        with tempfile.TemporaryDirectory(prefix=".state-", dir=self.home) as directory:
            path = Path(directory) / "state.json"
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(_json_line(self.state).encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, self.home / "state.json")

    def emit(self, kind, data, now, mono, provenance="observed", adapter="collector", version="1"):
        if self._damaged:
            raise RuntimeError("spool damaged")
        try:
            _string_keys(data)
            if kind not in DATA_KEYS:
                raise ValueError("invalid collector kind")
            if provenance not in ("observed", "inferred") or not isinstance(adapter, str) or len(adapter) > 64:
                raise ValueError("invalid envelope metadata")
            cleaned = _clean_data(kind, data, adapter=adapter)
            if kind == "host.vitals" and cleaned != data:
                raise ValueError("invalid vitals sample")
            cleaned = _privacy_data(kind, cleaned)
            cleaned = _cap_strings(cleaned)
            cleaned = _privacy_data(kind, cleaned)
            _validate_filtered_data(kind, cleaned)
            if (not isinstance(version, str) or not _private_string_safe(version)
                    or (adapter in ("claude-register", "codex-rollout") and not _hook_check(version, "id"))):
                version = ""
            version = version[:64]
            if not _private_string_safe(version):
                version = ""
            sequence = self.state["host_seq"] + 1
            event = {"v": 1, "kind": kind, "host_id": self.config["host_id"],
                     "epoch": self.state["epoch"], "boot_id": self.state["boot_id"],
                     "host_seq": sequence, "ts": float(round(now, 3)), "mono": float(round(mono, 3)),
                     "provenance": provenance, "source": {"adapter": adapter, "version": version},
                     "data": cleaned}
            # Structural metadata cannot be blanked without changing its meaning
            # or breaking the wire schema. Refuse it before reserving a sequence.
            envelope = dict(event, data=None)
            if _privacy_data(kind, envelope) != envelope:
                raise ValueError("private envelope metadata")
            line = _json_line(event).encode("utf-8")
            if len(line) > 262144:
                raise ValueError("event line too long")
        except (ValueError, TypeError, UnicodeError, RecursionError, OverflowError) as exc:
            raise EventRefused("invalid or private event") from exc
        self.state["host_seq"] = sequence
        self.save_state()
        segments = _segments(self.folder)
        path = segments[-1][1] if segments else None
        if path is None or path.stat().st_size + len(line) > self.config["max_segment_bytes"]:
            path = self.folder / ("seg-%012d.jsonl" % sequence)
        descriptor = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        before = os.fstat(descriptor).st_size
        try:
            try:
                remaining = memoryview(line)
                while remaining:
                    written = os.write(descriptor, remaining)
                    if written == 0:
                        raise OSError("short write")
                    remaining = remaining[written:]
            except BaseException:
                try:
                    os.ftruncate(descriptor, before)
                except Exception:
                    self._damaged = True
                    raise
                raise
        finally:
            os.close(descriptor)
        if self.account_reader is not None:
            self.account_reader.observe(kind, event["data"], adapter)
        try:
            segments = _segments(self.folder)
        except OSError:
            return
        for _, old_path in segments[:-self.config["max_segments"]]:
            try:
                old_path.unlink()
            except OSError:
                break

    def close(self):
        if self._lock is not None:
            os.close(self._lock)
            self._lock = None


def read_command(text, home, out, err, now):
    request = re.fullmatch(r"read (0|[1-9][0-9]{0,17})( [1-9][0-9]{0,4})?( refresh)?", text)
    if request is None or (request[2] is not None and int(request[2]) > 20000):
        err.write("refused\n")
        return 2
    since = int(request[1])
    maximum = int(request[2]) if request[2] is not None else 5000
    try:
        if request[3] is not None and Path(home).is_dir():
            fd = os.open(Path(home) / "refresh-request", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            try:
                os.fchmod(fd, 0o600)
                os.utime(fd, None)
            finally:
                os.close(fd)
        return _read_reply(since, maximum, home, out, err, now)
    except Exception:
        err.write("read failed\n")
        return 1


def _reverse_lines(stream):
    """Complete lines from the tail, without loading or parsing the segment."""
    position = stream.seek(0, os.SEEK_END)
    pending = b""
    tail = True
    while position:
        size = min(position, 65536)
        position -= size
        stream.seek(position)
        parts = (stream.read(size) + pending).split(b"\n")
        pending = parts[0]
        if tail:
            if len(parts) == 1:
                continue
            # The final fragment is either empty or an uncommitted torn line.
            parts.pop()
            tail = False
        for line in reversed(parts[1:]):
            yield line + b"\n"
    if pending and not tail:
        yield pending + b"\n"


def _seek_since(stream, since, epoch):
    """Binary seek in the writer's monotonically sequenced complete lines."""
    low, high = 0, stream.seek(0, os.SEEK_END)
    while low < high:
        middle = (low + high) // 2
        stream.seek(middle)
        if middle:
            stream.readline()  # Only inspect a complete line after the midpoint.
        event = next((event for event in _events(stream) if event.get("epoch") == epoch), None)
        if event is not None and event["host_seq"] <= since:
            low = stream.tell()
        else:
            high = middle
    stream.seek(low)


def _read_reply(since, maximum, home, out, err, now):
    home = Path(home)
    try:
        config = _load_json(home / "config.json")
        state = _validate_state(_load_json(home / "state.json"))
        if not isinstance(config, dict):
            raise ValueError("invalid metadata")
        host = config["host_id"]
        epoch, boot, reserved = state["epoch"], state["boot_id"], state["host_seq"]
        if not isinstance(host, str) or re.fullmatch(r"[a-z0-9-]{1,32}", host) is None:
            raise ValueError("invalid metadata")
    except (OSError, ValueError, UnicodeError, KeyError, RecursionError):
        err.write("not initialized\n")
        return 3
    segments = _segments(home / "spool")
    last = reserved
    for _, path in reversed(segments):
        complete = None
        try:
            with open(path, "rb") as stream:
                for event in _events(_reverse_lines(stream)):
                    if event.get("epoch") == epoch:
                        complete = event["host_seq"]
                        break
        except FileNotFoundError:
            continue
        if complete is not None:
            last = complete
            break
    header = {"v": 1, "host_id": host, "epoch": epoch, "boot_id": boot,
              "first_seq": segments[0][0] if segments else last + 1,
              "last_seq": last, "now": float(round(now, 3))}
    out.write(_json_line(header))
    start = 0
    for index, (first, _) in enumerate(segments):
        if first <= since + 1:
            start = index
        else:
            break
    count = 0
    for _, path in segments[start:]:
        try:
            with open(path, "rb") as stream:
                if since >= int(path.name[4:-6]):
                    _seek_since(stream, since, epoch)
                for event in _events(stream):
                    if event.get("epoch") != epoch or not since < event["host_seq"] <= last:
                        continue
                    out.write(_json_line(event))
                    count += 1
                    if count >= maximum:
                        return 0
        except FileNotFoundError:
            continue
    return 0


class _UTF8Output:
    def __init__(self, stream):
        self.stream = stream

    def write(self, text):
        return self.stream.buffer.write(text.encode("utf-8"))


def main(argv, environ):
    if len(argv) < 2 or argv[1] not in ("read", "run"):
        return 2
    home = environ.get("LAB_COLLECTOR_HOME")
    if home is None:
        home = os.path.expanduser("~/.lab-collector")
    if argv[1] == "read":
        request = environ.get("SSH_ORIGINAL_COMMAND", " ".join(argv[1:]))
        return read_command(request, home, _UTF8Output(sys.stdout), sys.stderr, time.time())

    def read_file(path):
        return Path(path).read_text(encoding="utf-8")

    def run_cmd(args, env=None):
        try:
            result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    text=True, env=env, timeout=15)
            return result.stdout if result.returncode == 0 else ""
        except (OSError, subprocess.SubprocessError):
            return ""

    darwin = platform.system() == "Darwin"
    probe_mod = load_probe(os.path.dirname(os.path.abspath(__file__)))
    ticks = None if darwin else os.sysconf("SC_CLK_TCK")
    return run(home=home, probe_mod=probe_mod, darwin=darwin,
               claude_dir=os.path.expanduser("~/.claude/sessions"),
               codex_root=os.path.expanduser("~/.codex/sessions"),
               boot_id_value=boot_id(darwin, read_file, run_cmd),
               start_key=lambda pid: proc_start_key(pid, darwin, read_file, run_cmd),
               start_value=lambda key: start_epoch(key, darwin, read_file, ticks),
               clock=time.time, mono=time.monotonic, sleep=time.sleep)


def boot_id(darwin, read_file, run_cmd):
    try:
        if darwin:
            value = run_cmd(["sysctl", "-n", "kern.bootsessionuuid"])
        else:
            value = read_file("/proc/sys/kernel/random/boot_id")
        if isinstance(value, str):
            value = value.strip()
        return value if _valid_boot_id(value) else ""
    except Exception:
        return ""


def load_probe(bin_dir):
    spec = importlib.util.spec_from_file_location("probe", os.path.join(bin_dir, "probe.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def proc_start_key(pid, darwin, read_file, run_cmd):
    return ar.af.proc_start_key(pid, darwin, read_file, run_cmd)


def start_epoch(key, darwin, read_file, clk_tck):
    if key is None:
        return None
    try:
        if darwin:
            return float(time.mktime(time.strptime(key, "%a %b %d %H:%M:%S %Y")))
        for line in read_file("/proc/stat").splitlines():
            parts = line.split()
            if parts and parts[0] == "btime":
                return float(int(parts[1]) + int(key) / clk_tck)
    except (OSError, ValueError, IndexError, TypeError, OverflowError, ZeroDivisionError):
        return None
    return None


def _report_error(adapter, exc):
    sys.stderr.write("%s %s\n" % (adapter, type(exc).__name__))


def vitals_once(spool, probe_mod, darwin, now, mono):
    try:
        data = probe_mod.vitals(darwin)
        cleaned = _clean_data("host.vitals", data)
        if cleaned != data:
            raise ValueError("invalid vitals sample")
        spool.emit("host.vitals", cleaned, now, mono, adapter="sampler")
    except Exception as exc:
        _report_error("vitals", exc)


def sample_once(spool, probe_mod, darwin, start_key, start_value, now, mono, ignored=lambda pid: False,
                facts=None):
    try:
        result = probe_mod.metrics_darwin() if darwin else probe_mod.metrics_linux()
    except (OSError, ValueError, KeyError) as exc:
        _report_error("sampler", exc)
        result = {"ok": False}
    inventory, helpers = [], {}
    # Only a probe that reads git facts knows these arguments (a rolling upgrade).
    asked = {} if facts is None else {"facts": facts, "helpers": helpers}
    def worktrees(cwds):
        try:
            data, links = probe_mod.discover_worktrees(cwds, spool.home, **asked)
            inventory.append(_clean_data("git.worktrees", data, "sampler"))
            return links
        except Exception as exc:
            _report_error("sampler", exc)
            return {}
    try:
        if callable(getattr(probe_mod, "discover_worktrees", None)):
            result["procs"] = probe_mod.processes(darwin, worktrees=worktrees,
                                                  **({"helpers": helpers} if asked else {}))
        else:
            result["procs"] = probe_mod.processes(darwin)
        if isinstance(result["procs"], list):
            result["procs"] = [dict(group, pids=[pid for pid in group["pids"] if not ignored(pid)])
                               for group in result["procs"]]
            result["procs"] = [group for group in result["procs"] if group["pids"]]
    except Exception as exc:
        _report_error("sampler", exc)
        result["procs"] = None
    try:
        result["sys"] = probe_mod.system_detail(darwin)
    except Exception as exc:
        _report_error("sampler", exc)
    spool.emit("host.sample", result, now, mono, adapter="sampler")
    if inventory:
        data = inventory[-1]
        signature = _json_line({"repos": sorted(
            (dict(repo, worktrees=sorted(repo["worktrees"], key=lambda item: item["id"]))
             for repo in data["repos"]), key=lambda repo: _json_line(repo))})
        previous_inventory, sent = getattr(spool, "_worktrees_sent", (None, None))
        if signature != previous_inventory or sent is None or mono - sent >= 60:
            spool.emit("git.worktrees", data, now, mono, adapter="sampler")
            spool._worktrees_sent = signature, mono
    if isinstance(result.get("procs"), list):
        previous = spool.state["procs"]
        current = {}
        for group in result["procs"]:
            for pid in group["pids"]:
                raw_key = start_key(pid)
                if raw_key is None:
                    current.update({key: data for key, data in previous.items() if data["pid"] == pid})
                    continue
                key = "%s:%s" % (pid, raw_key)
                if key in previous:
                    current[key] = previous[key]
                else:
                    value = start_value(raw_key)
                    if value is None:
                        current.update({old: data for old, data in previous.items() if data["pid"] == pid})
                        continue
                    current[key] = {"pid": pid, "start": float(value),
                                    "tool": group["tool"], "label": group["label"]}
        for key in list(previous):
            if key not in current:
                data = previous.pop(key)
                spool.emit("proc.exit", data, now, mono, adapter="sampler")
        for key, data in current.items():
            if key not in previous:
                previous[key] = data
                spool.emit("proc.start", data, now, mono, adapter="sampler")
    spool.save_state()


class CodexRollouts:
    def __init__(self, sessions_root, mono=time.monotonic):
        self.sessions_root = Path(sessions_root)
        self.mono = mono

    def _emit(self, spool, state, kind, data, now):
        spool.emit(kind, data, now, self.mono(), adapter="codex-rollout", version=state["version"])

    def _unsupported(self, spool, state, reason, now):
        if not state["unsupported"]:
            state["unsupported"] = reason
            self._emit(spool, state, "adapter.unsupported",
                       {"adapter": "codex-rollout", "reason": reason}, now)

    @staticmethod
    def _parse(raw):
        try:
            value = json.loads(raw, parse_constant=_reject_constant)
            return value if isinstance(value, dict) else {}
        except (ValueError, UnicodeError, RecursionError):
            return {}

    @staticmethod
    def _object(value):
        return value if isinstance(value, dict) else {}

    def _map(self, value, state):
        payload = self._object(value.get("payload"))
        data = {"harness": "codex", "session_id": state["session_id"]}
        if value.get("type") == "compacted" and type(payload.get("window_number")) is int:
            data["window_number"] = payload["window_number"]
            return "compaction", data
        if value.get("type") != "event_msg":
            return None, None
        event_type = payload.get("type")
        if event_type in ("task_started", "task_complete") and _hook_check(payload.get("turn_id"), "id"):
            data["turn_id"] = payload["turn_id"]
            if event_type == "task_started":
                return "turn.start", data
            if type(payload.get("duration_ms")) is int:
                data["duration_ms"] = payload["duration_ms"]
                return "turn.end", data
        if event_type != "token_count":
            return None, None
        info = self._object(payload.get("info"))
        total = self._object(info.get("total_token_usage"))
        for key in ("total_tokens", "input_tokens", "output_tokens"):
            if type(total.get(key)) is int:
                data[key] = total[key]
        for source, target in ((info.get("model_context_window"), "context_window"),
                               (self._object(info.get("last_token_usage")).get("input_tokens"), "last_input_tokens")):
            if type(source) is int:
                data[target] = source
        limits = payload.get("rate_limits")
        if isinstance(limits, dict):
            data["rate_limits"] = {}
            for name in ("primary", "secondary"):
                part = limits.get(name)
                if not isinstance(part, dict):
                    continue
                cleaned = {}
                percent = part.get("used_percent")
                if type(percent) is int or (type(percent) is float and math.isfinite(percent)):
                    cleaned["used_percent"] = percent
                for key in ("window_minutes", "resets_at"):
                    if type(part.get(key)) is int:
                        cleaned[key] = part[key]
                data["rate_limits"][name] = cleaned
        return "token.usage", data

    def poll(self, spool, now):
        tracked = spool.state["codex"]
        candidates = []
        seen = set()
        for path in self.sessions_root.glob("[0-9][0-9][0-9][0-9]/[0-9][0-9]/[0-9][0-9]/rollout-*.jsonl"):
            try:
                info = os.stat(path, follow_symlinks=False)
            except FileNotFoundError:
                continue
            except (OSError, ValueError, UnicodeError, RecursionError) as exc:
                seen.add(path.relative_to(self.sessions_root).as_posix())
                _report_error("codex-rollout", exc)
                continue
            if stat.S_ISREG(info.st_mode) and info.st_mtime >= now - 86400:
                candidates.append((info.st_mtime, path))
                seen.add(path.relative_to(self.sessions_root).as_posix())
        for _, path in sorted(candidates, reverse=True)[:50]:
            name = path.relative_to(self.sessions_root).as_posix()
            seen.add(name)
            state = checkpoint = None
            try:
                with ExitStack() as stack:
                    try:
                        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
                    except FileNotFoundError:
                        seen.discard(name)
                        continue
                    stack.callback(os.close, descriptor)
                    info = os.fstat(descriptor)
                    if not stat.S_ISREG(info.st_mode) or info.st_mtime < now - 86400:
                        seen.discard(name)
                        continue
                    stream = stack.enter_context(os.fdopen(descriptor, "rb", closefd=False))
                    if name in tracked and info.st_size < tracked[name]["offset"]:
                        del tracked[name]
                    state = tracked.setdefault(name, {"offset": 0, "session_id": None, "version": "",
                                               "unsupported": False, "last_usage_ts": None, "pending_usage": None})
                    if state["unsupported"] and state["session_id"] is None:
                        continue
                    first_sight = state["session_id"] is None
                    checkpoint = dict(state)
                    stream.seek(state["offset"])
                    while True:
                        checkpoint = dict(state)
                        raw = stream.readline(1048577)
                        if len(raw) > 1048576:
                            # Discard the rest without joining chunks or parsing content.
                            while raw and not raw.endswith(b"\n"):
                                raw = stream.readline(1048577)
                            complete = raw.endswith(b"\n")
                            if complete:
                                state["offset"] = stream.tell()
                            if complete or state["session_id"] is not None:
                                self._unsupported(spool, state, "line too long", now)
                            if not complete or state["session_id"] is None:
                                break
                            continue
                        if not raw.endswith(b"\n"):
                            break
                        state["offset"] = stream.tell()
                        value = self._parse(raw)
                        if state["session_id"] is None:
                            payload = value.get("payload")
                            if (value.get("type") != "session_meta" or not isinstance(payload, dict)
                                    or not _hook_check(payload.get("id"), "id")
                                    or not isinstance(payload.get("cli_version"), str)):
                                self._unsupported(spool, state, "first line not session_meta", now)
                                break
                            state["session_id"] = payload["id"]
                            state["version"] = payload["cli_version"] if _hook_check(payload["cli_version"], "id") else ""
                            self._emit(spool, state, "session.start",
                                       {"harness": "codex", "session_id": state["session_id"],
                                        "version": state["version"]}, now)
                            continue
                        kind, data = self._map(value, state)
                        if kind == "token.usage":
                            try:
                                observed = ar.af.account_time(value.get("timestamp"))
                            except ValueError:
                                observed = None  # Unknown source time is separate from envelope time.
                            state["pending_usage"] = dict(_cap_strings(data), _observed_at=observed)
                        elif kind is not None and not first_sight:
                            self._emit(spool, state, kind, data, now)
                    checkpoint = dict(state)
                    if (state["pending_usage"] is not None
                            and (state["last_usage_ts"] is None or now - state["last_usage_ts"] >= 10)):
                        data = dict(state["pending_usage"])
                        data["observed_at"] = data.pop("_observed_at", None)
                        state["pending_usage"] = None
                        state["last_usage_ts"] = now
                        self._emit(spool, state, "token.usage", data, now)
            except (OSError, ValueError, UnicodeError, RecursionError) as exc:
                if checkpoint is not None:
                    # Retry the failing line; keep earlier fully handled lines.
                    state.clear()
                    state.update(checkpoint)
                _report_error("codex-rollout", exc)
        for name in list(tracked):
            if name not in seen:
                del tracked[name]
        spool.save_state()


class ClaudeHooks:
    """Tail observer inboxes; the spool remains the only event writer."""
    def __init__(self, inbox, mono=time.monotonic, harness="claude"):
        if harness not in ("claude", "codex", "agy"):
            raise ValueError("invalid hook harness")
        self.harness = harness
        self.adapter = getattr(self, "adapter_name", harness + "-hook")
        self.state_key = getattr(self, "state_key", harness + "_hooks")
        self.inbox = Path(inbox)
        self.mono = mono
        self.quiet_since = {}

    def source_name(self, name):
        return _hook_source_name(name, self.harness)

    def _decode(self, value, source):
        if value.get("kind") not in HOOK_FIELDS:
            raise ValueError("invalid hook kind")
        data = _hook_data(value["kind"], value.get("data"))
        if (data["harness"] != self.harness
                or source != "%s-%s.jsonl" % (self.harness, data["session_id"])):
            raise ValueError("invalid hook session")
        kind = None if data.get("lab", {}).get("role") == "account-reader" else value["kind"]
        return kind, data

    def _line(self, value, source, now):
        if (not isinstance(value, dict) or type(value.get("v")) is not int
                or value["v"] != 1 or type(value.get("ts")) not in (int, float)
                or not 0 <= value["ts"] <= 10 ** 12 or not math.isfinite(value["ts"])):
            raise ValueError("invalid hook line")
        kind, data = self._decode(value, source)
        return kind, data, value["ts"]

    def _emit(self, spool, kind, data, timestamp, value):
        spool.emit(kind, data, timestamp, self.mono(), adapter=self.adapter)

    def _lock_quiet_tail(self, descriptor, state):
        # The caller releases this lock after retiring the canonical name. A
        # waiting hook must recheck that name before it can write this inode.
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        latest = os.fstat(descriptor)
        if (latest.st_size, latest.st_mtime_ns) != (state["size"], state["mtime_ns"]):
            raise OSError("hook tail changed")

    def _drain(self, spool, descriptor, size, source, state, now, torn=False):
        while state["offset"] < size:
            before = state["offset"]
            # One committed line per lock. Nothing buffered survives the unlock;
            # spool persistence must not hold up hooks on this inbox inode.
            fcntl.flock(descriptor, fcntl.LOCK_SH | fcntl.LOCK_NB)
            try:
                end = min(size, os.fstat(descriptor).st_size)
                offset, length, raw, complete = before, 0, b"", False
                while offset < end:
                    chunk = os.pread(descriptor, min(4097, end - offset), offset)
                    if not chunk:
                        break
                    newline = chunk.find(b"\n")
                    if newline >= 0:
                        chunk = chunk[:newline + 1]
                    offset += len(chunk)
                    length += len(chunk)
                    # Accumulate short reads, but never retain an oversized tail.
                    raw = (raw + chunk)[:4097]
                    complete = newline >= 0
                    if complete:
                        break
                oversized = length > 4096
            finally:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
            if offset == before or (not complete and not torn):
                break
            kind, data, timestamp = "adapter.unsupported", None, now
            reason = "line too long" if oversized else "missing or mistyped field"
            if not oversized and complete:
                try:
                    value = json.loads(raw, parse_constant=_reject_constant)
                    kind, data, timestamp = self._line(value, source, now)
                except (ValueError, TypeError, UnicodeError, RecursionError, OverflowError):
                    data = None
            refused_line = data is None
            if refused_line:
                data = {"adapter": self.adapter, "reason": reason}
            state["offset"] = offset
            try:
                if kind is not None:
                    self._emit(spool, kind, data, timestamp, value if not refused_line else None)
            except EventRefused:
                refused_line = True
            except BaseException:
                state["offset"] = before
                raise
            if refused_line:
                # A refused line is consumed permanently. Keep the count outside
                # per-file checkpoints so retirement cannot erase it.
                refused = spool.state.setdefault("inbox_refused", {})
                refused[self.state_key] = refused.get(self.state_key, 0) + 1

    def poll(self, spool, now):
        tracked = spool.state.setdefault(self.state_key, {})
        try:
            directory = os.open(self.inbox, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            spool.save_state()
            return
        try:
            seen = set()
            for name in sorted(os.listdir(directory)):
                source = self.source_name(name)
                if source is None:
                    continue
                seen.add(name)
                try:
                    with ExitStack() as stack:
                        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                        stack.callback(os.close, descriptor)
                        info = os.fstat(descriptor)
                        if not stat.S_ISREG(info.st_mode):
                            seen.discard(name)
                            continue
                        state = tracked.get(name)
                        if (state is None or (state["dev"], state["ino"]) != (info.st_dev, info.st_ino)
                                or info.st_size < state["offset"]):
                            state = {"offset": 0, "dev": info.st_dev, "ino": info.st_ino,
                                     "size": info.st_size, "mtime_ns": info.st_mtime_ns, "quiet_since": now}
                            tracked[name] = state
                            self.quiet_since[name] = self.mono()
                        elif (info.st_size, info.st_mtime_ns) != (state["size"], state["mtime_ns"]):
                            state.update(size=info.st_size, mtime_ns=info.st_mtime_ns, quiet_since=now)
                            self.quiet_since[name] = self.mono()
                        quiet_start = self.quiet_since.setdefault(name, self.mono())
                        self._drain(spool, descriptor, info.st_size, source, state, now)
                        torn = state["offset"] != info.st_size
                        # Allow a slow/live writer to finish; an unchanged tail
                        # after 60 seconds is recoverable only with no writer lock.
                        if torn and self.mono() - quiet_start < 60:
                            continue
                        if name == source:
                            latest = os.stat(name, dir_fd=directory, follow_symlinks=False)
                            if (latest.st_dev, latest.st_ino) != (info.st_dev, info.st_ino):
                                continue
                            private = ".draining-%s-%s" % (secrets.token_hex(8), source)
                            # Persist the private checkpoint before rename so a restart
                            # can recover either side of the rename without replaying.
                            tracked[private] = state
                            spool.save_state()
                            try:
                                if torn:
                                    self._lock_quiet_tail(descriptor, state)
                                try:
                                    os.rename(name, private, src_dir_fd=directory, dst_dir_fd=directory)
                                finally:
                                    if torn:
                                        fcntl.flock(descriptor, fcntl.LOCK_UN)
                            except OSError:
                                del tracked[private]
                                raise
                            del tracked[name]
                            self.quiet_since[private] = self.quiet_since.pop(name)
                            seen.discard(name)
                            name = private
                            seen.add(name)
                            # Forget the canonical inode on disk before unlink
                            # can free it for reuse by a new canonical file.
                            spool.save_state()
                        elif torn:
                            self._lock_quiet_tail(descriptor, state)
                            fcntl.flock(descriptor, fcntl.LOCK_UN)
                        # Drain anything a writer committed around the rename, then
                        # lock again for the size check and deletion as one step.
                        latest = os.fstat(descriptor)
                        self._drain(spool, descriptor, latest.st_size, source, state, now, torn=torn)
                        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        if state["offset"] == os.fstat(descriptor).st_size:
                            os.unlink(name, dir_fd=directory)
                            seen.discard(name)
                except FileNotFoundError:
                    seen.discard(name)
                except (OSError, ValueError, UnicodeError, RecursionError):
                    # Paths and exception text must never become events or logs.
                    continue
            for name in list(tracked):
                if name not in seen:
                    del tracked[name]
            for name in list(self.quiet_since):
                if name not in seen:
                    del self.quiet_since[name]
        finally:
            os.close(directory)
            spool.save_state()


class ContextInbox(ClaudeHooks):
    """Only this strict, dedicated observer source can supply context readings."""
    state_key = "context_inbox"
    adapter_name = "context-statusline"
    source_name = staticmethod(_context_source_name)

    def _line(self, value, source, now):
        if (not isinstance(value, dict) or set(value) != {"v", "kind", "ts", "provenance", "data"}
                or value.get("kind") != "context.reading"
                or value.get("provenance") not in ("observed", "inferred")):
            raise ValueError("invalid context line")
        return super()._line(value, source, now)

    def _decode(self, value, source):
        return "context.reading", _context_data(value["data"])

    def _emit(self, spool, kind, data, timestamp, value):
        provenance = value["provenance"] if kind == "context.reading" else "observed"
        spool.emit(kind, data, timestamp, self.mono(), provenance=provenance, adapter=self.adapter)


class HandoffInbox(ClaudeHooks):
    """The command's own four-field source shares hook retirement and locks."""
    state_key = "handoff_inbox"
    adapter_name = "handoff"
    source_name = staticmethod(_handoff_source_name)

    def _line(self, value, source, now):
        return "handoff", _handoff_data(value), now


class AccountsInbox(ClaudeHooks):
    """Use the hook adapter's locking, checkpoint and rename protocol."""
    state_key = "accounts_inbox"
    adapter_name = "account-statusline"
    source_name = staticmethod(_accounts_source_name)

    def _decode(self, value, source):
        if value.get("kind") != "accounts.reading":
            raise ValueError("invalid reading kind")
        data = ar.af.clean_account_reading(value.get("data"))
        if data["source"] != "statusline" or source != "accounts-%s.jsonl" % data["provider"]:
            raise ValueError("invalid reading source")
        return "accounts.reading", data


DEAD_REGISTER_RECHECK = 60.0  # seconds before a dead register file's process is looked up again


class ClaudeRegister:
    def __init__(self, sessions_dir, mono=time.monotonic, ignored=lambda pid: False,
                 start_key=lambda pid: None):
        self.sessions_dir = Path(sessions_dir)
        self.ignored = ignored
        self.start_key = start_key
        self.mono = mono
        self.unsupported = set()
        # SP4-N2: file name -> (file stamp, pid, session id, when), for a process found dead
        # at first sight, so a register file nobody removes costs one lookup, not one per poll.
        self.dead = {}

    def poll(self, spool, now):
        try:
            with os.scandir(self.sessions_dir) as entries:
                files = sorted((entry for entry in entries
                                if re.fullmatch(r"[0-9]{1,10}\.json", entry.name)), key=lambda entry: entry.name)
        except FileNotFoundError:
            files = []
        current = {}
        for entry in files:
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                descriptor = os.open(entry.path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
                with os.fdopen(descriptor, "rb") as stream:
                    info = os.fstat(stream.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_size > 65536:
                        continue
                    raw = stream.read(65537)
                    stamp = (info.st_mtime_ns, info.st_size)
                if len(raw) > 65536:
                    continue
                register = json.loads(raw, parse_constant=_reject_constant)
            except (OSError, ValueError, UnicodeError, RecursionError):
                register = None
            if (not isinstance(register, dict)
                    or type(register.get("pid")) is not int
                    or not 1 <= register["pid"] <= 2147483647
                    or not _hook_check(register.get("sessionId"), "id")
                    or not _hook_check(register.get("status"), "name")):
                if entry.name not in self.unsupported:
                    self.unsupported.add(entry.name)
                    spool.emit("adapter.unsupported", {"adapter": "claude-register",
                               "reason": "missing or mistyped field"}, now, self.mono(),
                               adapter="claude-register", version="")
                continue
            self.unsupported.discard(entry.name)
            if self.ignored(register["pid"]):
                continue
            key = "%s:%s" % (register["pid"], register["sessionId"])
            # Existing identities keep their file-based update/end lifecycle.
            if key not in spool.state["claude"]:
                seen = self.dead.get(entry.name)
                identity = (stamp, register["pid"], register["sessionId"])
                if seen is not None and seen[0] == identity and self.mono() - seen[1] < DEAD_REGISTER_RECHECK:
                    continue
                if self.start_key(register["pid"]) is None:
                    self.dead[entry.name] = (identity, self.mono())
                    continue
            self.dead.pop(entry.name, None)
            data = {"harness": "claude", "pid": register["pid"],
                    "session_id": register["sessionId"], "status": register["status"]}
            for source, target in (("procStart", "proc_start"), ("kind", "kind"),
                                   ("entrypoint", "entrypoint"), ("version", "version"), ("name", "name")):
                value = register.get(source)
                form = "id" if target in ("proc_start", "version") else "name"
                data[target] = value if _hook_check(value, form) else ""
            current[key] = data
        present = {entry.name for entry in files}
        self.dead = {name: value for name, value in self.dead.items() if name in present}
        previous = spool.state["claude"]
        for key in list(previous):
            if key not in current:
                data = previous.pop(key)
                spool.emit("session.end", data, now, self.mono(),
                           adapter="claude-register", version=data["version"])
        for key, data in current.items():
            old = previous.get(key)
            previous[key] = data
            if old is None:
                kind = "session.start"
            elif old["status"] != data["status"] or old["name"] != data["name"]:
                kind = "session.update"
            else:
                continue
            spool.emit(kind, data, now, self.mono(), adapter="claude-register", version=data["version"])
        spool.save_state()


def run(home, probe_mod, darwin, claude_dir, codex_root, boot_id_value, start_key,
        start_value, clock, mono, sleep, max_loops=None, install_signals=True):
    try:
        spool = Spool(home, boot_id_value)
    except Exception as exc:
        _report_error("collector", exc)
        return 1
    stopped = False
    handlers = {}
    accounts_stop = threading.Event()
    accounts = facts = None

    def stop(signum, frame):
        nonlocal stopped
        stopped = True

    try:
        if install_signals:
            for signum in (signal.SIGTERM, signal.SIGINT):
                handlers[signum] = signal.getsignal(signum)
                signal.signal(signum, stop)
        try:
            spool.emit("collector.start", {"version": collector_code(Path(__file__).resolve().parent),
                       "python": "%s.%s" % sys.version_info[:2],
                       "os": "Darwin" if darwin else "Linux"}, clock(), mono())
        except Exception as exc:
            _report_error("collector", exc)
        accounts = ar.Reader(Path(home) / "accounts", clock=clock, mono=mono,
                             enabled=spool.config["accounts_enabled"], start_key=start_key,
                             codex_limits_enabled=spool.config["codex_limits_enabled"])
        spool.account_reader = accounts
        accounts.start(accounts_stop)
        try:
            # Permit a rolling upgrade with a probe that predates git facts.
            if callable(getattr(probe_mod, "GitFacts", None)):
                facts = probe_mod.GitFacts()
        except Exception as exc:
            _report_error("git-facts", exc)
        claude = ClaudeRegister(claude_dir, mono=mono, ignored=accounts.ignored, start_key=start_key)
        codex = CodexRollouts(codex_root, mono=mono)
        hooks = ClaudeHooks(Path(home) / "inbox", mono=mono)
        codex_hooks = ClaudeHooks(Path(home) / "inbox", mono=mono, harness="codex")
        agy_hooks = ClaudeHooks(Path(home) / "inbox", mono=mono, harness="agy")
        account_inbox = AccountsInbox(Path(home) / "inbox", mono=mono)
        handoffs = HandoffInbox(Path(home) / "inbox", mono=mono)
        context_inbox = ContextInbox(Path(home) / "inbox", mono=mono)
        next_sample = mono()
        next_vitals = next_sample
        next_adapter = next_sample
        next_heartbeat = next_sample + 30
        loops = 0
        account_pending = {}
        while not stopped and (max_loops is None or loops < max_loops):
            try:
                (Path(home) / "refresh-request").unlink()
            except FileNotFoundError:
                pass
            else:
                accounts.request_refresh()
            current = mono()
            if current >= next_sample:
                try:
                    sample_once(spool, probe_mod, darwin, start_key, start_value, clock(), mono(),
                                ignored=accounts.ignored, facts=facts)
                except Exception as exc:
                    _report_error("sampler", exc)
                next_sample = mono() + spool.config["sample_interval"]
            if mono() >= next_vitals:
                # Permit a rolling upgrade with a probe that predates vitals.
                if callable(getattr(probe_mod, "vitals", None)):
                    vitals_once(spool, probe_mod, darwin, clock(), mono())
                next_vitals = mono() + spool.config["vitals_interval"]
            if mono() >= next_adapter:
                for adapter, name in ((claude, "claude-register"), (codex, "codex-rollout"),
                                      (hooks, "claude-hook"), (codex_hooks, "codex-hook"),
                                      (agy_hooks, "agy-hook"), (account_inbox, "account-statusline"),
                                      (handoffs, "handoff"), (context_inbox, "context-statusline")):
                    try:
                        adapter.poll(spool, clock())
                    except Exception as exc:
                        _report_error(name, exc)
                next_adapter = mono() + spool.config["adapter_interval"]
            for data in accounts.drain():
                account_pending[data["provider"]] = data
            for provider, data in list(account_pending.items()):
                try:
                    spool.emit("accounts.reading", data, clock(), mono(), adapter="account-reader")
                    del account_pending[provider]
                except Exception as exc:
                    _report_error("account-reader", exc)
            if mono() >= next_heartbeat:
                try:
                    spool.emit("heartbeat", {}, clock(), mono())
                except Exception as exc:
                    _report_error("collector", exc)
                next_heartbeat = mono() + 30
            loops += 1
            if stopped or (max_loops is not None and loops >= max_loops):
                break
            delay = min(next_sample, next_vitals, next_adapter, next_heartbeat) - mono()
            if delay > 0:
                sleep(delay)
        return 0
    finally:
        accounts_stop.set()
        if facts is not None:
            facts.close()
        if accounts is not None:
            accounts.close()
        try:
            for signum, handler in handlers.items():
                signal.signal(signum, handler)
        finally:
            spool.close()


if __name__ == "__main__":
    sys.exit(main(sys.argv, os.environ))
