"""Accounts and usage feed for the dashboard (P4b, docs/p4b-accounts.md section 2).

Python 3.9, standard library only.

The feed runs three fixed, read-only account commands on a cadence, parses
their output into a small allow-listed shape and serves it at /accounts.json.

- Imports stay disabled; live.main enables the feed after startup configuration.
- Commands are fixed argv tuples, never built from input, never run in a shell.
- Parsers fail closed: an unknown shape gives {"status": "unsupported"} and
  never a guess or any of the raw text.
- Emails are masked at once and the raw value dropped; the organisation name
  is reduced to a boolean.
"""
import grp
import hashlib
import json
import math
import os
import selectors
import signal
import pwd
import re
import stat
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path

CLAUDE_ACCOUNT_ARGV = ("claude", "auth", "status", "--json")
CLAUDE_USAGE_ARGV = ("claude", "-p", "/usage", "--output-format",
                     "stream-json", "--verbose", "--no-session-persistence")
AGY_USAGE_ARGV = ("agy", "usage", "--json")

USAGE_EVERY = 300        # seconds, D-A4
ACCOUNT_EVERY = 1800     # seconds, D-A4
REFRESH_FLOOR = 60       # seconds between forced refreshes, D-A4
TICK_EVERY = 30          # seconds between the feed thread's steps (R8)
RUN_TIMEOUT = 30         # seconds per command
OUTPUT_CAP = 1024 * 1024  # bytes of stdout kept per command

DOT = "•••"


def _alnum(text):
    return text.isascii() and text.isalnum()


def mask_email(value):
    """Mask an address as "u•••@e•••.com"; anything odd gives "hidden"."""
    if not isinstance(value, str) or value.count("@") != 1:
        return "hidden"
    local, domain = value.split("@")
    name, dot, tld = domain.rpartition(".")
    if not local or not name or not dot or re.fullmatch(r"[A-Za-z]{2,12}", tld) is None:
        return "hidden"
    if not _alnum(local[0]) or not _alnum(name[0]):
        return "hidden"
    return local[0] + DOT + "@" + name[0] + DOT + "." + tld


def account_fingerprint(provider, ident):
    """Keep only a versioned, provider-separated one-way account identifier."""
    if not isinstance(provider, str) or not isinstance(ident, str) or not 1 <= len(ident) <= 320:
        return None
    try:
        payload = b"lab-ops-account-v1\0" + provider.encode("utf-8") + b"\0" + ident.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return hashlib.sha256(payload).hexdigest()[:16]


# ---------------------------------------------------------------- parsers

UNSUPPORTED = {"status": "unsupported"}
MAX_TEXT = 64
# Kept free text: plain words, ids and ISO times only; markup and '@' fail closed.
TEXT_RE = re.compile(r"[A-Za-z0-9 _.:+-]{1,%d}" % MAX_TEXT)

AGY_GROUPS = ("Gemini Models", "Claude and GPT models")
AGY_WINDOWS = ("weekly", "5h")


class _Unsupported(Exception):
    """Raised inside a parser; turned into UNSUPPORTED, never carrying text."""


def _json(raw):
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, AttributeError):
        raise _Unsupported()


def _text(value, optional=False):
    """A short string in TEXT_RE's conservative charset, or None when optional."""
    if value is None and optional:
        return None
    if not isinstance(value, str) or not TEXT_RE.fullmatch(value):
        raise _Unsupported()
    return value


def _number(value, low, high):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _Unsupported()
    if not math.isfinite(value) or not low <= value <= high:
        raise _Unsupported()
    return value


def _time(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return _number(value, 0, 1e11)
    return _text(value, optional=True)


def _fail_closed(parse):
    def wrapped(raw):
        try:
            return parse(raw)
        except Exception:  # _Unsupported, and RecursionError etc. from odd input
            return dict(UNSUPPORTED)
    wrapped.__name__ = parse.__name__
    wrapped.__doc__ = parse.__doc__
    return wrapped


@_fail_closed
def parse_claude_account(raw):
    """`claude auth status --json` → {"status": "ok", "account": {...}}."""
    data = _json(raw)
    if not isinstance(data, dict) or not isinstance(data.get("loggedIn"), bool):
        raise _Unsupported()
    org = data.get("orgName")
    if org is not None and not isinstance(org, str):
        raise _Unsupported()
    email = data.get("email")
    if isinstance(email, str):
        email = email.strip()  # one address for both the mask and the fingerprint
    account = {
        "email": mask_email(email),
        "logged_in": data["loggedIn"],
        "plan": _text(data.get("subscriptionType"), optional=True),
        "plan_tier": _text(data.get("planTier"), optional=True),
        "has_org": bool(org),
    }
    if data["loggedIn"] and isinstance(email, str):
        if mask_email(email) != "hidden":
            fingerprint = account_fingerprint("claude", email.lower())
            if fingerprint is not None:
                account["fingerprint"] = fingerprint
    return {"status": "ok", "account": account}


def _claude_row(row):
    if not isinstance(row, dict) or not isinstance(row.get("is_active"), bool):
        raise _Unsupported()
    scope = row.get("scope")
    label = None
    if scope is not None:
        if not isinstance(scope, dict):
            raise _Unsupported()
        model = scope.get("model")
        if model is not None:
            if not isinstance(model, dict):
                raise _Unsupported()
            label = _text(model.get("display_name"), optional=True)
    return {
        "kind": _text(row.get("kind")),
        "group": _text(row.get("group"), optional=True),
        "label": label,
        "percent": _number(row.get("percent"), 0, 100),
        "resets_at": _time(row.get("resets_at")),
        "severity": _text(row.get("severity"), optional=True),
        "is_active": row["is_active"],
    }


@_fail_closed
def parse_claude_usage(raw):
    """Read usage_report.rate_limits from the last assistant stream-json line."""
    try:
        text = raw.decode("utf-8")
    except (UnicodeDecodeError, AttributeError):
        raise _Unsupported()
    report = None
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except ValueError:
            raise _Unsupported()
        if not isinstance(item, dict):
            raise _Unsupported()
        if item.get("type") == "assistant":
            report = item.get("usage_report")
    if not isinstance(report, dict):
        raise _Unsupported()
    limits = report.get("rate_limits", {"limits": []})
    if not isinstance(limits, dict) or not isinstance(limits.get("limits"), list):
        raise _Unsupported()
    extra = limits.get("extra_usage")
    if extra is not None:
        if not isinstance(extra, dict) or not isinstance(extra.get("is_enabled"), bool):
            raise _Unsupported()
    return {"status": "ok",
            "meters": [_claude_row(row) for row in limits["limits"]],
            "plan_limits": bool(limits["limits"]),
            "has_extra_usage": extra["is_enabled"] if extra is not None else False}


@_fail_closed
def parse_agy_usage(raw):
    """Read command.data.groups, retaining known group names and windows only."""
    data = _json(raw)
    command = data.get("command") if isinstance(data, dict) else None
    payload = command.get("data") if isinstance(command, dict) else None
    groups = payload.get("groups") if isinstance(payload, dict) else None
    if not isinstance(groups, list) or not groups:
        raise _Unsupported()
    meters = []
    for group in groups:
        if not isinstance(group, dict):
            raise _Unsupported()
        if group.get("name") not in AGY_GROUPS:
            continue
        buckets = group.get("buckets")
        if not isinstance(buckets, list) or not buckets:
            raise _Unsupported()
        for bucket in buckets:
            if not isinstance(bucket, dict):
                raise _Unsupported()
            if bucket.get("window") not in AGY_WINDOWS:
                continue
            left = _number(bucket.get("remaining_fraction"), 0, 1)
            meters.append({"group": group["name"], "kind": bucket["window"],
                           "percent": round((1 - left) * 100, 1),
                           "resets_at": _time(bucket.get("reset_time"))})
    if not meters:
        raise _Unsupported()
    return {"status": "ok", "meters": meters}


# AI1 wire vocabulary. Never substitute free text for unknown vendor fields.
ACCOUNT_PLANS = frozenset(("free", "pro", "max", "team", "enterprise", "ultra",
                           "plus", "business", "education", "api"))
ACCOUNT_ERRORS = frozenset(("timeout", "missing", "exit", "runner", "too_large",
                            "unsupported", "identity_unverified"))
METER_GROUPS = frozenset(("weekly", "session", "claude", "codex",
                         "Gemini Models", "Claude and GPT models"))
METER_LABELS = frozenset(("all", "primary", "secondary", "Gemini", "Claude and GPT",
                         "Sonnet", "Opus", "Haiku", "Model-A", "Model-B",
                         "Claude Sonnet", "Claude Opus", "Claude Haiku", "Fable", "Claude Fable",
                         "Gemini Pro", "Gemini Flash"))
METER_WINDOWS = frozenset(("5h", "7d", "quota"))
MASK_RE = re.compile(r"[A-Za-z0-9]•••@[A-Za-z0-9]•••\.[A-Za-z]{2,12}")
FINGERPRINT_RE = re.compile(r"[0-9a-f]{16}")


def account_number(value, low=0, high=1e11):
    try:
        return type(value) in (int, float) and math.isfinite(value) and low <= value <= high
    except OverflowError:
        return False


def account_time(value):
    """Normalize only explicit seconds or timezone-aware ISO calendar times."""
    if account_number(value):
        return value
    if not isinstance(value, str) or len(value) > 64:
        raise ValueError("invalid reset")
    try:
        value = re.sub(r"\.([0-9]+)(?=Z$|[+-][0-9]{2}:[0-9]{2}$)",
                       lambda match: "." + (match[1] + "000000")[:6], value)
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if result.tzinfo is None:
            raise ValueError("missing timezone")
        stamp = result.timestamp()
        if account_number(stamp):
            return stamp
    except (ValueError, OverflowError, OSError):
        pass
    raise ValueError("invalid reset")


def clean_account_reading(data, session=False):
    """Rebuild an AI1 reading at every trust boundary; never copy free text.

    `session` is hub-only, for derived passive Codex limits. Collector lines
    can never claim that source. Null read_at means no successful reading yet.
    """
    if not isinstance(data, dict) or not all(key in data for key in (
            "provider", "source", "account", "meters", "read_at", "attempt_at")):
        raise ValueError("missing reading field")
    provider, source = data["provider"], data["source"]
    if (provider not in ("claude", "codex", "agy")
            or source not in (("session",) if session else ("command", "statusline"))
            or (session and provider != "codex")):
        raise ValueError("invalid reading source")
    account = data["account"]
    if not isinstance(account, dict) or account.get("state") not in ("signed_in", "signed_out", "unknown"):
        raise ValueError("invalid account state")
    if provider == "codex" and (account["state"] != "unknown"
            or "email_masked" in account or "plan" in account):
        raise ValueError("codex identity unavailable")
    clean_account = {"state": account["state"]}
    fingerprint = account.get("fingerprint")
    if (not session and ((provider == "codex" and account["state"] == "unknown")
            or (provider == "claude" and account["state"] == "signed_in"))
            and isinstance(fingerprint, str) and FINGERPRINT_RE.fullmatch(fingerprint)):
        clean_account["fingerprint"] = fingerprint
    if account["state"] == "signed_in" and provider != "codex":
        email = account.get("email_masked")
        if isinstance(email, str) and (email == "hidden" or MASK_RE.fullmatch(email)):
            clean_account["email_masked"] = email
        plan = account.get("plan")
        if isinstance(plan, str) and plan in ACCOUNT_PLANS:
            clean_account["plan"] = plan
    read_at, attempt = data["read_at"], data["attempt_at"]
    if (not account_number(attempt) or (read_at is not None
            and (not account_number(read_at) or read_at > attempt))):
        raise ValueError("invalid reading time")
    rows = data["meters"]
    if not isinstance(rows, list) or len(rows) > 64:
        raise ValueError("invalid meters")
    if account["state"] == "signed_out" and rows:
        raise ValueError("logout has meters")
    meters = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("invalid meter")
        group, label, window = row.get("group"), row.get("label"), row.get("window")
        if (not isinstance(group, str) or group not in METER_GROUPS
                or not isinstance(label, str) or label not in METER_LABELS
                or not ((type(window) is int and 1 <= window <= 525600)
                        or (isinstance(window, str) and window in METER_WINDOWS))):
            raise ValueError("unknown meter")
        clean = dict(group=group, label=label, window=window)
        for key, high in (("used_percent", 100), ("resets_at", 1e11)):
            if key in row:
                if not account_number(row[key], high=high):
                    raise ValueError("invalid meter number")
                clean[key] = row[key]
        meters.append(clean)
    result = dict(provider=provider, source=source, account=clean_account,
                  meters=meters, read_at=read_at, attempt_at=attempt)
    if "error" in data:
        if not isinstance(data["error"], str) or data["error"] not in ACCOUNT_ERRORS:
            raise ValueError("invalid reading error")
        result["error"] = data["error"]
    return result


def account_command_meters(provider, rows):
    """Translate the existing command parsers into the narrower wire contract."""
    result = []
    for row in rows:
        kind = row.get("kind")
        window = {"weekly_all": "7d", "weekly_scoped": "7d", "five_hour": "5h",
                  "weekly": "7d", "5h": "5h", "session": "5h"}.get(kind)
        if window is None:
            raise ValueError("unknown meter window")
        if kind == "weekly_scoped" and not row.get("label"):
            raise ValueError("unknown scoped meter")
        item = dict(group=row.get("group") or "claude", label=row.get("label") or "all", window=window,
                    used_percent=row["percent"])
        if row.get("resets_at") is not None:
            item["resets_at"] = account_time(row["resets_at"])
        result.append(item)
    return clean_account_reading(dict(provider=provider, source="command", account={"state": "unknown"},
        meters=result, read_at=0, attempt_at=0))["meters"]


@_fail_closed
def parse_agy_reading(raw):
    """Share the legacy parser, but expose coverage loss in the AI1 contract."""
    result = parse_agy_usage(raw)
    if result.get("status") != "ok":
        return result
    groups = _json(raw)["command"]["data"]["groups"]
    for group in groups:
        if group.get("name") not in AGY_GROUPS:
            raise _Unsupported()
        for bucket in group["buckets"]:
            if bucket.get("window") not in AGY_WINDOWS:
                raise _Unsupported()
    return result


# ---------------------------------------------------------------- runner

FIXED_COMMANDS = (CLAUDE_ACCOUNT_ARGV, CLAUDE_USAGE_ARGV, AGY_USAGE_ARGV)


def _private_group(user, entries):
    """Return a primary gid only when its sole possible member is this user."""
    try:
        group = grp.getgrgid(user.pw_gid)
        if (group.gr_name != user.pw_name
                or not user.pw_name
                or any(member != user.pw_name for member in group.gr_mem)
                or not any(entry.pw_name == user.pw_name and entry.pw_uid == user.pw_uid
                           for entry in entries)
                or any((entry.pw_name != user.pw_name or entry.pw_uid != user.pw_uid)
                       and entry.pw_gid == user.pw_gid for entry in entries)):
            return None
        return user.pw_gid
    except (KeyError, OSError, ValueError):
        return None


def _group_trust(user):
    """Snapshot membership once, before walking any candidate's files."""
    try:
        entries = pwd.getpwall()
    except (KeyError, OSError, ValueError):
        return None, frozenset()
    private_gid = _private_group(user, entries)
    try:
        groups = grp.getgrall()
    except (KeyError, OSError, ValueError):
        return private_gid, frozenset()
    if (not user.pw_name
            or not any(entry.pw_name == user.pw_name and entry.pw_uid == user.pw_uid
                       for entry in entries)
            or any(entry.pw_name == user.pw_name and entry.pw_uid != user.pw_uid
                   for entry in entries)):
        return private_gid, frozenset()

    def allowed(entry):
        return ((entry.pw_name == user.pw_name and entry.pw_uid == user.pw_uid)
                or (entry.pw_name == "root" and entry.pw_uid == 0)
                or (sys.platform == "darwin" and entry.pw_name == "_mbsetupuser"
                    and 0 < entry.pw_uid < 500))

    by_name = {}
    for entry in entries:
        by_name.setdefault(entry.pw_name, []).append(entry)
    by_gid = {}
    for group in groups:
        by_gid.setdefault(group.gr_gid, set()).update(group.gr_mem)
    owner_only = set()
    # grp cannot expose macOS nested groups; accepted for single-user machines.
    for gid, members in by_gid.items():
        if (user.pw_name in members
                and all(member in by_name and all(allowed(entry) for entry in by_name[member])
                        for member in members)
                and all(allowed(entry) for entry in entries if entry.pw_gid == gid)):
            owner_only.add(gid)
    return private_gid, frozenset(owner_only)


def _trusted_mode(info, private_gid, owner_only):
    return (not info.st_mode & 0o002
            and (not info.st_mode & 0o020 or info.st_gid == private_gid
                 or info.st_gid in owner_only))


def _trusted_directory(info, uid, private_gid, owner_only):
    return (stat.S_ISDIR(info.st_mode) and info.st_uid in (0, uid)
            and _trusted_mode(info, private_gid, owner_only))


def _command_target(candidate, uid, private_gid, directory=False, owner_only=frozenset()):
    """Walk links without normalizing away any unchecked parent directory."""
    current = Path("/")
    if not _trusted_directory(current.lstat(), uid, private_gid, owner_only):
        return None
    pending = deque(str(candidate).split("/"))
    hops = 0
    while pending:
        part = pending.popleft()
        if part in ("", "."):
            continue
        if part == "..":
            current = current.parent
            continue
        target = current / part
        info = target.lstat()
        if stat.S_ISLNK(info.st_mode):
            # Link mode bits are meaningless; its checked parent protects it.
            if info.st_uid not in (0, uid) or hops >= 8:
                return None
            hops += 1
            link = os.readlink(target)
            if link.startswith("/"):
                current = Path("/")
            pending.extendleft(reversed(link.split("/")))
        elif pending:
            if not _trusted_directory(info, uid, private_gid, owner_only):
                return None
            current = target
        else:
            if directory:
                return str(target) if _trusted_directory(info, uid, private_gid, owner_only) else None
            if (not stat.S_ISREG(info.st_mode)
                    or info.st_uid not in (0, uid)
                    or not _trusted_mode(info, private_gid, owner_only)
                    or not os.access(target, os.X_OK)):
                return None
            return str(target)
    return str(current) if directory else None


def resolve_command(name):
    """Search absolute PATH entries, passwd home and fixed system installs.

    Every directory and link in the chain must be trusted. Return only the
    final executable's absolute path, for execution without another lookup.
    """
    if name not in {argv[0] for argv in FIXED_COMMANDS} | {"codex"} or "/" in name or name in (".", ".."):
        return None
    uid = os.getuid()
    folders = [Path(part) for part in os.get_exec_path()
               if part.startswith("/") and not any(piece in (".", "..") for piece in part.split("/"))]
    private_gid = None
    owner_only = frozenset()
    try:
        user = pwd.getpwuid(uid)
        private_gid, owner_only = _group_trust(user)
        home = user.pw_dir
        if home.startswith("/"):
            folders.append(Path(home) / ".local/bin")
    except (KeyError, OSError, ValueError):
        pass
    folders.extend((Path("/opt/homebrew/bin"), Path("/usr/local/bin")))
    for folder in folders:
        try:
            target = _command_target(folder / name, uid, private_gid, owner_only=owner_only)
            if target is not None:
                return target
        except (OSError, ValueError, RuntimeError):
            continue
    return None


def _path_folder(value):
    return (value.startswith("/") and os.pathsep not in value and "\n" not in value
            and not any(part in (".", "..") for part in value.split("/")))


def command_environment():
    """Restore login names and give interpreters/helpers only trusted PATH dirs."""
    child_env = dict(os.environ)
    uid, private_gid = os.getuid(), None
    owner_only = frozenset()
    try:
        user = pwd.getpwuid(uid)
        private_gid, owner_only = _group_trust(user)
        child_env.update(USER=user.pw_name, LOGNAME=user.pw_name)
    except (KeyError, OSError, ValueError):
        pass
    folders = []
    for part in os.get_exec_path():
        if not _path_folder(part):
            continue
        try:
            target = _command_target(part, uid, private_gid, directory=True, owner_only=owner_only)
            if target is not None and _path_folder(target):
                folders.append(target)
        except (OSError, ValueError, RuntimeError):
            continue
    child_env["PATH"] = os.pathsep.join(folders)
    return child_env


BINARY_MAGICS = frozenset((b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf",
                           b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe",
                           b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca"))


def _command_execution(executable, argv, environment):
    """Return a native executable and argv; never let the kernel read a #!."""
    if not isinstance(environment.get("PATH"), str):
        return None
    try:
        with open(executable, "rb") as stream:
            magic = stream.read(4)
            if magic in BINARY_MAGICS:
                return executable, list(argv)
            if not magic.startswith(b"#!"):
                return None
            stream.seek(0)
            first = stream.readline(128)
        if len(first) > 127:
            return None
        line = first[:-1] if first.endswith(b"\n") else first
        if any((byte < 0x21 and byte not in (0x20, 0x09)) or byte >= 0x7f for byte in line):
            return None
        words = re.split(rb"[ \t]+", line[2:].rstrip(b" \t"))
        if not words or not words[0].startswith(b"/") or len(words) > 2:
            return None
        uid = os.getuid()
        try:
            private_gid, owner_only = _group_trust(pwd.getpwuid(uid))
        except (KeyError, OSError, ValueError):
            private_gid = None
            owner_only = frozenset()
        interpreter = _command_target(os.fsdecode(words[0]), uid, private_gid, owner_only=owner_only)
        if interpreter is None:
            return None
        if os.path.basename(words[0]) == b"env" or os.path.basename(interpreter) == "env":
            if (len(words) != 2 or re.fullmatch(rb"[A-Za-z0-9_.+-]+", words[1]) is None
                    or words[1].startswith(b"-") or words[1] in (b".", b"..", b"env")):
                return None
            for folder in environment["PATH"].split(os.pathsep):
                if not folder:
                    continue
                candidate = os.path.join(folder, os.fsdecode(words[1]))
                if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                    interpreter = _command_target(candidate, uid, private_gid, owner_only=owner_only)
                    break
            else:
                return None
            if interpreter is None or os.path.basename(interpreter) == "env":
                return None
        elif len(words) != 1:
            return None
        with open(interpreter, "rb") as stream:
            if stream.read(4) not in BINARY_MAGICS:
                return None
        return interpreter, [interpreter, executable] + list(argv[1:])
    except (OSError, ValueError, RuntimeError):
        return None


def proc_start_key(pid, darwin, read_file, run_cmd):
    """Process identity shared with the collector; never inspect environments."""
    try:
        if darwin:
            return run_cmd(["ps", "-o", "lstart=", "-p", str(pid)],
                           env={"LC_ALL": "C"}).strip() or None
        text = read_file("/proc/%s/stat" % pid)
        rest = text[text.rindex(")") + 2:].split()
        return rest[19]
    except (OSError, ValueError, IndexError, TypeError):
        return None


def _local_start_key(pid):
    def run_cmd(argv, env):
        try:
            result = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    text=True, env=env, timeout=15)
            return result.stdout if result.returncode == 0 else ""
        except (OSError, subprocess.SubprocessError):
            return ""
    return proc_start_key(pid, sys.platform == "darwin",
                          lambda path: Path(path).read_text(encoding="utf-8"), run_cmd)


def _registry_pid(name):
    return (re.fullmatch(r"[0-9]{1,10}", name) is not None
            and 1 <= int(name) <= 2147483647 and str(int(name)) == name)


def _registry_key(key):
    # Linux ticks or a Darwin lstart, plus the same conservative fake-key form.
    return isinstance(key, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._:+-]{0,127}", key) is not None


_SWEEP_LIMIT = 16
_registry_reported = False   # the unusable-registry line is written once per process


class _CheckRegistry:
    """Private, descriptor-relative registry shared by independent runners."""
    def __init__(self, start_key):
        self.start_key = start_key
        self.owned = {}
        self.lock = threading.Lock()
        self.closed = False
        self.last_sweep = None
        self.sweep_offset = 0

    def _open_directory(self, create=False):
        try:
            return self._directory(create)
        except OSError as exc:
            # A missing registry is normal; anything else (a symlinked ancestor, a
            # folder that is not private) is reported once per process, without any path.
            global _registry_reported
            if not isinstance(exc, FileNotFoundError) and not _registry_reported:
                _registry_reported = True
                sys.stderr.write("account-check registry unavailable %s\n" % type(exc).__name__)
            raise

    @staticmethod
    def _directory(create=False):
        value = os.environ.get("LAB_COLLECTOR_HOME")
        if value is None:
            try:
                value = os.path.expanduser("~/.lab-collector")
            except (KeyError, ValueError):
                raise OSError("collector home unavailable") from None
        home = Path(value)
        if not home.is_absolute() or ".." in home.parts:
            raise OSError("invalid collector home")
        parts = home.parts[1:] + ("run", "account-checks")
        descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for index, part in enumerate(parts):
                if create:
                    try:
                        os.mkdir(part, 0o700, dir_fd=descriptor)
                    except FileExistsError:
                        pass
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                dir_fd=descriptor)
                os.close(descriptor)
                descriptor = child
                if create and index >= len(home.parts) - 2:
                    os.fchmod(descriptor, 0o700)
            info = os.fstat(descriptor)
            if info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise PermissionError("registry folder is not private")
            return descriptor
        except BaseException:
            os.close(descriptor)
            raise

    @staticmethod
    def _read(directory, name):
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                             dir_fd=directory)
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_size > 128
                    or info.st_uid != os.geteuid() or info.st_mode & 0o077):
                return None, info
            raw = stream.read(129)
        try:
            key = raw.decode("ascii")
        except UnicodeDecodeError:
            return None, info
        return (key if _registry_key(key) else None), info

    @staticmethod
    def _unlink(directory, name, expected):
        try:
            current = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if (current.st_dev, current.st_ino) == (expected.st_dev, expected.st_ino):
                os.unlink(name, dir_fd=directory)
        except OSError:
            pass

    def register(self, group, key):
        if not _registry_pid(str(group)) or not _registry_key(key):
            return
        directory = None
        info = None
        with self.lock:
            if self.closed:
                return
            try:
                directory = self._open_directory(create=True)
                try:
                    previous, old_info = self._read(directory, str(group))
                except FileNotFoundError:
                    previous = None
                if previous is not None and previous != key and self.start_key(group) == key:
                    # Publishing our own reused group must not leave its old identity.
                    self._unlink(directory, str(group), old_info)
                descriptor = os.open(str(group), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                     0o600, dir_fd=directory)
                with os.fdopen(descriptor, "wb") as stream:
                    info = os.fstat(stream.fileno())
                    os.fchmod(stream.fileno(), 0o600)
                    stream.write(key.encode("ascii"))
                self.owned[group] = (directory, info)
                directory = None  # Retain the directory until this check ends.
            except OSError:
                # An unsafe/unavailable registry never hides a user process.
                if directory is not None and info is not None:
                    self._unlink(directory, str(group), info)
            finally:
                if directory is not None:
                    os.close(directory)

    def remove(self, group):
        with self.lock:
            entry = self.owned.pop(group, None)
        if entry is not None:
            directory, info = entry
            try:
                self._unlink(directory, str(group), info)
            finally:
                os.close(directory)

    def close(self):
        with self.lock:
            self.closed = True
            groups = list(self.owned)
        for group in groups:
            self.remove(group)

    def contains(self, pid, now):
        try:
            directory = self._open_directory()
        except OSError:
            return False
        try:
            names = [name for name in os.listdir(directory) if _registry_pid(name)]
            if not names:
                return False
            with self.lock:
                sweep = self.last_sweep is None or now - self.last_sweep >= 60
                if sweep:
                    self.last_sweep = now
            if sweep:
                # At most a few lookups per sweep (one ps each on macOS); later sweeps continue.
                ordered = sorted(names)
                with self.lock:
                    start = self.sweep_offset % len(ordered)
                    batch = (ordered[start:] + ordered[:start])[:_SWEEP_LIMIT]
                    self.sweep_offset = start + len(batch)
                for name in batch:
                    try:
                        key, info = self._read(directory, name)
                        if key is None:
                            continue
                        current = self.start_key(int(name))
                        if current is None:
                            # Only a leader that is really gone loses its entry; an
                            # unreadable key of a live one is not evidence.
                            os.getpgid(int(name))
                            continue
                        if current != key:
                            self._unlink(directory, name, info)
                    except ProcessLookupError:
                        self._unlink(directory, name, info)
                    except (OSError, OverflowError):
                        continue
            group = os.getpgid(pid)
            if not _registry_pid(str(group)):
                return False
            key, _ = self._read(directory, str(group))
            return key is not None and self.start_key(group) == key
        except (OSError, OverflowError):
            return False
        finally:
            os.close(directory)


class CommandRunner:
    """Bound stdout while reading, and remember our own process identities.

    No other process's environment is read. The declared role is inherited by
    hooks; pid/start-key pairs exclude our checks from sampling/registers too.
    """
    def __init__(self, start_key=None):
        self.start_key = start_key if start_key is not None else _local_start_key
        self.registry = _CheckRegistry(lambda pid: self.start_key(pid))
        self.pids = {}
        self.remembered = {}
        self.lock = threading.Lock()
        self.active = {}
        self.closed = threading.Event()

    @staticmethod
    def _kill_group(process):
        # Once wait has reaped the leader, its pid/group number can be reused.
        if process.returncode is not None:
            return
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            # macOS also reports EPERM for an unreaped zombie-only group.
            pass

    def close(self):
        self.closed.set()
        with self.lock:
            active = list(self.active.values())
        for process in active:
            self._kill_group(process)
        self.registry.close()

    def ignored(self, pid):
        if type(pid) is not int or not 1 <= pid <= 2147483647:
            return False
        now = time.monotonic()
        with self.lock:
            for old_pid, (_, expiry) in list(self.remembered.items()):
                if now >= expiry:
                    del self.remembered[old_pid]
            previous = self.pids.get(pid)
            direct = pid in self.pids
            groups = set(self.active)
            remembered = self.remembered.get(pid)
        try:
            member = pid in groups
            if groups and not member:
                try:
                    member = os.getpgid(pid) in groups
                except (OSError, OverflowError):
                    pass  # A finished tracked pid still has its start-key check.
            if not member and (direct or remembered is not None):
                current = self.start_key(pid)
                if remembered is not None and current == remembered[0]:
                    return True
                if remembered is None and direct and (current is None or current == previous):
                    return True
            if not member:
                member = self.registry.contains(pid, now)
            if member:
                try:
                    current = self.start_key(pid)
                except (OSError, OverflowError):
                    current = None
                if current is not None:
                    with self.lock:
                        if self.remembered.get(pid, (None,))[0] != current:
                            self.remembered.pop(pid, None)
                            self.remembered[pid] = (current, now + 900)
                        if len(self.remembered) > 256:
                            del self.remembered[next(iter(self.remembered))]
                return True
            return False
        except (OSError, OverflowError):
            return False

    def __call__(self, argv, timeout, cwd):
        if not isinstance(argv, (tuple, list)) or tuple(argv) not in FIXED_COMMANDS:
            raise ValueError("not a fixed accounts command")
        process = None
        if self.closed.is_set():
            return None, b""
        executable = resolve_command(argv[0])
        if executable is None:
            return 127, b""
        try:
            cwd = Path(cwd)
            cwd.mkdir(mode=0o700, parents=True, exist_ok=True)
            cwd.chmod(0o700)
            child_env = dict(command_environment(), LAB_ROLE="account-reader")
            execution = _command_execution(executable, argv, child_env)
            if execution is None:
                return 127, b""
            executable, child_argv = execution
            process = subprocess.Popen(child_argv, executable=executable, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, shell=False, cwd=cwd, env=child_env, start_new_session=True)
            with self.lock:
                self.active[process.pid] = process
            if self.closed.is_set():
                self._kill_group(process)
                return None, b""
            identity = self.start_key(process.pid)
            with self.lock:
                self.pids[process.pid] = identity
                if len(self.pids) > 4096:
                    del self.pids[next(iter(self.pids))]
            self.registry.register(process.pid, identity)
            deadline, out = time.monotonic() + timeout, bytearray()
            with selectors.DefaultSelector() as ready:
                ready.register(process.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not ready.select(remaining):
                        raise subprocess.TimeoutExpired(argv, timeout)
                    chunk = process.stdout.read1(min(65536, OUTPUT_CAP + 1 - len(out)))
                    if not chunk:
                        break
                    out.extend(chunk)
                    if len(out) > OUTPUT_CAP:
                        self._kill_group(process)
                        process.wait(timeout=1)
                        return 0, bytes(out)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(argv, timeout)
            code = process.wait(timeout=remaining)
            return code, bytes(out)
        except subprocess.TimeoutExpired:
            return None, b""
        except FileNotFoundError:
            return 127, b""
        except OSError:
            return 126, b""
        finally:
            if process is not None:
                try:
                    self._kill_group(process)
                    process.wait(timeout=1)
                finally:
                    self.registry.remove(process.pid)
                    with self.lock:
                        self.active.pop(process.pid, None)
                    process.stdout.close()


def subprocess_runner(argv, timeout, cwd):
    """Use the shared tagged, streaming runner; retain the feed's error codes."""
    code, output = CommandRunner()(argv, timeout, cwd)
    return (127 if code == 126 else code), output


# ---------------------------------------------------------------- feed

class _Job:
    def __init__(self, argv, every, parse):
        self.argv, self.every, self.parse = argv, every, parse
        self.last_run = None   # time of the last attempt, good or bad
        self.running = False
        self.status = "pending"
        self.error = None      # short fixed code, never command output
        self.good = None       # last good parse result
        self.as_of = None      # time of the last good reading


class Feed:
    """Cache, cadence and route for the three account commands."""

    def __init__(self, runner, clock, enabled=False, cwd=None, on_refresh=None):
        self.runner, self.clock, self.enabled = runner, clock, bool(enabled)
        self.cwd = Path(cwd) if cwd is not None else None
        self.on_refresh = on_refresh
        self.jobs = {
            "claude_account": _Job(CLAUDE_ACCOUNT_ARGV, ACCOUNT_EVERY, parse_claude_account),
            "claude_usage": _Job(CLAUDE_USAGE_ARGV, USAGE_EVERY, parse_claude_usage),
            "agy_usage": _Job(AGY_USAGE_ARGV, USAGE_EVERY, parse_agy_usage),
        }
        self.last_forced = None
        self.refresh_wanted = False
        self.lock = threading.Lock()
        self._wake = threading.Event()

    def _claim(self, now, force):
        """Mark due jobs as running and return them (under the lock)."""
        chosen = []
        for job in self.jobs.values():
            due = job.last_run is None or now - job.last_run >= job.every
            if not job.running and (force or due):
                job.running, job.last_run = True, now
                chosen.append(job)
        return chosen

    def _run(self, job, now):
        try:
            code, out = self.runner(list(job.argv), RUN_TIMEOUT, cwd=self.cwd)
        except Exception:
            code, out, error = None, b"", "runner"
        else:
            error = None
        if error is None:
            if code is None:
                error = "timeout"
            elif code != 0:
                error = "exit"
            elif not isinstance(out, bytes) or len(out) > OUTPUT_CAP:
                error = "too_large"
        result = None
        if error is None:
            try:
                result = job.parse(out)
                if not isinstance(result, dict):
                    raise TypeError("parse result")
            except Exception:
                error = "parse"
        with self.lock:
            job.running = False
            if error:
                job.status, job.error = "error", error
            elif result.get("status") != "ok":
                job.status, job.error = "unsupported", None
            else:
                job.status, job.error, job.good, job.as_of = "ok", None, result, now

    def _run_all(self, jobs, now):
        for job in jobs:
            self._run(job, now)
        return [job.argv for job in jobs]

    def tick(self, now):
        """Run whatever is due. Returns the argv tuples that ran."""
        if not self.enabled:
            return []
        with self.lock:
            jobs = self._claim(now, force=False)
        return self._run_all(jobs, now)

    def request_refresh(self, now):
        """Ask the feed thread for a forced refresh of usage and account.

        Runs nothing itself. Honours the REFRESH_FLOOR between forced
        refreshes; returns True when the request was accepted.
        """
        if not self.enabled:
            return False
        with self.lock:
            if self.last_forced is not None and now - self.last_forced < REFRESH_FLOOR:
                return False
            self.last_forced = now
            self.refresh_wanted = True
        if self.on_refresh is not None:
            self.on_refresh()
        self._wake.set()
        return True

    def step(self, now):
        """One pass of the feed thread: a requested refresh, else whatever is due."""
        if not self.enabled:
            return []
        with self.lock:
            force, self.refresh_wanted = self.refresh_wanted, False
            jobs = self._claim(now, force=force)
        return self._run_all(jobs, now)

    def run(self, stop):
        """The feed thread: step, then sleep TICK_EVERY seconds or until a refresh is asked.

        Never raises. Returns once `stop` is set (within TICK_EVERY seconds,
        or at once when the caller also sets the wake event).
        """
        while not stop.is_set():
            try:
                self.step(self.clock())
            except Exception:
                pass
            self._wake.wait(TICK_EVERY)
            self._wake.clear()

    def start(self, stop, thread_factory=threading.Thread):
        """Start run(stop) on its own daemon thread. A disabled feed starts nothing."""
        if not self.enabled:
            return None
        thread = thread_factory(target=self.run, args=(stop,), name="accounts-feed", daemon=True)
        thread.start()
        return thread

    @staticmethod
    def _combine(jobs):
        statuses = [job.status for job in jobs]
        for status in ("error", "unsupported", "pending"):
            if status in statuses:
                return status
        return "ok"

    def _provider(self, name, usage, account=None):
        parts = [usage] if account is None else [account, usage]
        item = {
            "provider": name,
            "account": dict(account.good["account"]) if account and account.good else {},
            "meters": [dict(m) for m in usage.good["meters"]] if usage.good else [],
            "as_of": usage.as_of,
            "status": self._combine(parts),
        }
        errors = [job.error for job in parts if job.status == "error"]
        if errors:
            item["error"] = errors[0]
        if account is not None:
            item["account_as_of"] = account.as_of
            item["has_extra_usage"] = bool(usage.good and usage.good["has_extra_usage"])
            item["plan_limits"] = usage.good["plan_limits"] if usage.good else None
        return item

    def body(self):
        if not self.enabled:
            return {"enabled": False, "providers": []}
        with self.lock:
            jobs = self.jobs
            return {"enabled": True, "providers": [
                self._provider("claude", jobs["claude_usage"], jobs["claude_account"]),
                self._provider("agy", jobs["agy_usage"]),
            ]}

    def route(self, path, query):
        """`/accounts.json[?refresh=1]` → (bytes, content type); else None."""
        if path != "/accounts.json":
            return None
        if "refresh=1" in (query or "").split("&"):
            self.request_refresh(self.clock())  # the feed thread runs it; answer from the cache now
        return json.dumps(self.body(), sort_keys=True).encode("ascii"), "application/json"

    HEADERS = (
        ("Cache-Control", "no-store"),
        ("Referrer-Policy", "no-referrer"),
        ("X-Content-Type-Options", "nosniff"),
    )

    def send(self, handler, path, query):
        """Answer /accounts.json on a BaseHTTPRequestHandler and return True; else False.

        live.py calls this before its `body = kind = None` line and returns
        when it is True (docs/p4b-accounts.md section 5).
        """
        hit = self.route(path, query)
        if hit is None:
            return False
        raw, kind = hit
        handler.send_response(200)
        handler.send_header("Content-Type", kind)
        handler.send_header("Content-Length", str(len(raw)))
        for name, value in self.HEADERS:
            handler.send_header(name, value)
        handler.end_headers()
        handler.wfile.write(raw)
        return True
