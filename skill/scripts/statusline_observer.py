#!/usr/bin/env python3
"""Silent status-line side observer; no transcript or harness files are read."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

MAX_INPUT_BYTES = 1024 * 1024
MAX_LINE_BYTES = 4096
MAX_FILE_BYTES = 1024 * 1024
APPEND_ATTEMPTS = 201
APPEND_WAIT = 0.1
APPEND_CEILING = 1.0
RETRY_SLEEP = 0.0005
CACHE_LOCK_CEILING = 2.0
CACHE_LOCK_SLEEP = 0.01
MAX_CONTEXT_WINDOW = 10000000

_spec = importlib.util.spec_from_file_location("account_parsers", Path(__file__).resolve().with_name("accounts_feed.py"))
af = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(af)
try:
    _address_spec = importlib.util.spec_from_file_location("context_address", Path(__file__).resolve().with_name("lab_address.py"))
    _address = importlib.util.module_from_spec(_address_spec)
    _address_spec.loader.exec_module(_address)
except BaseException:
    _address = None


def _reject_constant(value):
    raise ValueError("non-finite JSON number")


def _context_metadata(provider, payload):
    if provider != "claude" or _address is None:
        return None
    session = payload.get("session_id")
    context = payload.get("context_window")
    if (not isinstance(session, str) or re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", session) is None
            or not _address._address_free(session) or not isinstance(context, dict)):
        return None
    percent = context.get("used_percentage")
    window = context.get("context_window_size")
    provenance = "observed"
    if not af.account_number(percent, high=100):
        tokens = context.get("total_input_tokens")
        if (not af.account_number(tokens, high=float("inf")) or tokens <= 0
                or not af.account_number(window, high=float("inf")) or window <= 0):
            return None
        percent = min(1, tokens / window) * 100
        provenance = "inferred"
    data = dict(harness="claude", session_id=session, used_percent=percent)
    if type(window) is int and 1 <= window <= MAX_CONTEXT_WINDOW:
        data["window"] = window
    return data, provenance


def _inbox_name(provider):
    return "context-claude.jsonl" if provider == "context-claude" else "accounts-%s.jsonl" % provider


def _metadata(provider, payload, now):
    account, meters, unsupported = {"state": "unknown"}, [], False
    if provider == "claude":
        limits = payload.get("rate_limits")
        if not isinstance(limits, dict):
            return None
        for key, group, window in (("five_hour", "session", "5h"), ("seven_day", "weekly", "7d")):
            if key not in limits:
                continue
            part = limits[key]
            if not isinstance(part, dict):
                raise ValueError("invalid quota")
            item = dict(group=group, label="all", window=window, used_percent=part["used_percentage"])
            if part.get("resets_at") is not None:
                # Claude documents Unix seconds here, never a path or ISO text.
                if not af.account_number(part["resets_at"]):
                    raise ValueError("invalid reset")
                item["resets_at"] = part["resets_at"]
            meters.append(item)
    elif provider == "agy":
        email = payload.get("email")
        if isinstance(email, str) and email:
            account = dict(state="signed_in", email_masked=af.mask_email(email))
            plan = payload.get("plan_tier")
            if isinstance(plan, str) and plan in af.ACCOUNT_PLANS:
                account["plan"] = plan
        quota = payload.get("quota", {})
        if not isinstance(quota, dict):
            raise ValueError("invalid quota")
        buckets = {"gemini": ("Gemini Models", "Gemini"),
                   "gemini_pro": ("Gemini Models", "Gemini Pro"),
                   "gemini_flash": ("Gemini Models", "Gemini Flash"),
                   "claude": ("Claude and GPT models", "Claude and GPT"),
                   "claude_gpt": ("Claude and GPT models", "Claude and GPT")}
        if len(quota) > 64:
            raise ValueError("too many quotas")
        for name, part in quota.items():
            if name not in buckets:
                unsupported = True
                continue
            if not isinstance(part, dict):
                raise ValueError("invalid quota")
            group, label = buckets[name]
            # Never infer a duration or a percentage from a count-only quota.
            item = dict(group=group, label=label, window="quota")
            if "remaining_fraction" in part:
                fraction = part["remaining_fraction"]
                if not af.account_number(fraction, high=1):
                    raise ValueError("invalid quota fraction")
                item["used_percent"] = round((1 - fraction) * 100, 1)
            if part.get("reset_time") is not None:
                item["resets_at"] = af.account_time(part["reset_time"])
            elif "reset_in_seconds" in part:
                if not af.account_number(part["reset_in_seconds"], high=31536000):
                    raise ValueError("invalid reset duration")
                item["resets_at"] = now + part["reset_in_seconds"]
            if part.get("disabled") is True or "remaining_amount" in part:
                unsupported = True
            meters.append(item)
    else:
        return None
    if not meters and account["state"] == "unknown" and not unsupported:
        return None
    result = dict(provider=provider, source="statusline", account=account, meters=meters,
                  read_at=now, attempt_at=now)
    if unsupported:
        result["error"] = "unsupported"
    return af.clean_account_reading(result)


def _open_home(home):
    home = os.fspath(home)
    if not os.path.isabs(home) or os.path.realpath(home) != home:
        return None
    os.makedirs(home, mode=0o700, exist_ok=True)
    root = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    accepted = False
    try:
        info = os.fstat(root)
        current = os.lstat(home)
        if (os.path.realpath(home) != home or not stat.S_ISDIR(current.st_mode)
                or (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino)
                or stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid()):
            return None
        accepted = True
        return root
    finally:
        if not accepted:
            os.close(root)


def _append(home, provider, raw):
    root = _open_home(home)
    if root is None:
        return
    try:
        try:
            os.mkdir("inbox", 0o700, dir_fd=root)
        except FileExistsError:
            pass
        inbox = os.open("inbox", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
        try:
            info = os.fstat(inbox)
            if stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid():
                return
            name = _inbox_name(provider)
            # Both floors precede one final nonblocking readiness attempt.
            # Yield between retries throughout the budget. The ceiling wins
            # if scheduler oversleeps prevent reaching the attempt floor.
            started = time.monotonic()
            attempts = 0
            final_attempt = False
            while True:
                elapsed = time.monotonic() - started
                if final_attempt or elapsed >= APPEND_CEILING:
                    return
                final_attempt = attempts >= APPEND_ATTEMPTS and elapsed >= APPEND_WAIT
                if attempts and not final_attempt:
                    time.sleep(min(RETRY_SLEEP, APPEND_CEILING - elapsed))
                    if time.monotonic() - started >= APPEND_CEILING:
                        return
                attempts += 1
                try:
                    descriptor = os.open(name, os.O_RDWR | os.O_APPEND | os.O_CREAT |
                                         os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=inbox)
                except FileNotFoundError:
                    continue
                try:
                    info = os.fstat(descriptor)
                    if not stat.S_ISREG(info.st_mode):
                        return
                    try:
                        # Keep a rollback from truncating another hook's append.
                        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        continue
                    try:
                        current = os.stat(name, dir_fd=inbox, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
                        continue
                    info = os.fstat(descriptor)
                    # Under LOCK_EX, an unfinished line belongs to a dead writer.
                    # Separate it in the same write so it cannot swallow this event.
                    append_raw = raw
                    separator_needed = info.st_size and os.pread(descriptor, 1, info.st_size - 1) != b"\n"
                    if separator_needed:
                        append_raw = b"\n" + raw
                    if info.st_size + len(append_raw) > MAX_FILE_BYTES:
                        # Close a dead writer's tail even if this event cannot
                        # fit, so the collector can drain and retire the backlog.
                        if not separator_needed or info.st_size + 1 > MAX_FILE_BYTES:
                            return
                        append_raw = b"\n"
                    os.fchmod(descriptor, 0o600)
                    try:
                        if os.write(descriptor, append_raw) != len(append_raw):
                            raise OSError("short write")
                    except BaseException:
                        os.ftruncate(descriptor, info.st_size)
                        raise
                    if append_raw != b"\n":
                        # Capture this commit while its inbox lock is held. A
                        # later fallback append must not become part of our stamp.
                        info = os.fstat(descriptor)
                        return [info.st_dev, info.st_ino, info.st_size]
                finally:
                    os.close(descriptor)
        finally:
            os.close(inbox)
    finally:
        os.close(root)


def _inbox_identity(root, provider):
    try:
        inbox = os.open("inbox", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(inbox)
        if stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid():
            return None
        try:
            info = os.stat(_inbox_name(provider), dir_fd=inbox, follow_symlinks=False)
        except FileNotFoundError:
            return None
        if stat.S_ISREG(info.st_mode):
            return [info.st_dev, info.st_ino, info.st_size]
    finally:
        os.close(inbox)


def _deduplicated_append(home, provider, raw, data, now):
    """Suppress only a reading whose locked cache matches its inbox commit."""
    root = _open_home(home)
    if root is None:
        return
    try:
        info = os.fstat(root)
        if stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid():
            return
        context = provider == "context-claude"
        name = "context-claude.last" if context else "accounts-%s.last" % provider
        deadline = time.monotonic() + CACHE_LOCK_CEILING
        # A collector/cache replacement may race the open. Retry that inode
        # once, sharing one lock-wait budget across both descriptors.
        for _ in range(2):
            descriptor = os.open(name,
                                 os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                                 0o600, dir_fd=root)
            try:
                info = os.fstat(descriptor)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                        or stat.S_IMODE(info.st_mode) != 0o600):
                    return
                while True:
                    try:
                        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            # No cache reads, writes or invalidation on fallback.
                            if not context:
                                _append(home, provider, raw)
                            return
                        time.sleep(min(CACHE_LOCK_SLEEP, remaining))
                try:
                    current = os.stat(name, dir_fd=root, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
                    continue
                def digest(value):
                    return hashlib.sha256(json.dumps(value, sort_keys=True,
                        separators=(",", ":"), allow_nan=False).encode()).hexdigest()
                account = digest(data["session_id"] if context else data["account"])
                fingerprint = data["used_percent"] if context else digest(
                    {k: v for k, v in data.items() if k not in ("read_at", "attempt_at")})
                try:
                    previous = json.loads(os.read(descriptor, 16385), parse_constant=_reject_constant)
                    if not isinstance(previous, dict) or len(previous) > 64:
                        previous = {}
                except (ValueError, UnicodeError, RecursionError):
                    previous = {}
                last = previous.get(account)
                matches = (isinstance(last, list) and len(last) == 3
                    and (af.account_number(last[0], high=100) and abs(last[0] - fingerprint) < 1
                         if context else last[0] == fingerprint))
                if (matches
                        and af.account_number(last[1]) and 0 <= now - last[1] < 60
                        and isinstance(last[2], list) and len(last[2]) == 3
                        and all(type(part) is int and part >= 0 for part in last[2])
                        and (context or last[2] == _inbox_identity(root, provider))):
                    return
                identity = _append(home, provider, raw)
                if not identity:
                    return
                if account not in previous and len(previous) >= 64:
                    del previous[next(iter(previous))]
                previous[account] = [fingerprint, now, identity]
                encoded = json.dumps(previous, separators=(",", ":"), allow_nan=False).encode()
                os.lseek(descriptor, 0, os.SEEK_SET)
                os.ftruncate(descriptor, 0)
                if os.write(descriptor, encoded) != len(encoded):
                    raise OSError("short fingerprint write")
                return
            finally:
                os.close(descriptor)
        if not context:
            _append(home, provider, raw)
    finally:
        os.close(root)


def main(provider=None, stream=None, environ=None, clock=time.time):
    try:
        if _address is None:
            return 0
        if provider is None:
            provider = sys.argv[1] if len(sys.argv) == 2 else None
        if provider not in ("claude", "agy"):
            return 0
        stream = sys.stdin.buffer if stream is None else stream
        environ = os.environ if environ is None else environ
        raw = stream.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            return 0
        payload = json.loads(raw, parse_constant=_reject_constant)
        if not isinstance(payload, dict):
            return 0
        now = clock()
        home = environ.get("LAB_COLLECTOR_HOME")
        if home is None:
            home = os.path.expanduser("~/.lab-collector")
        # Each allowlist stands alone: malformed quotas cannot hide context,
        # and a bad context reading cannot interrupt existing account readings.
        for kind in ("accounts.reading", "context.reading"):
            try:
                source = provider
                if kind == "accounts.reading":
                    data = _metadata(provider, payload, now)
                    if data is None:
                        continue
                    event = dict(v=1, kind=kind, ts=now, data=data)
                else:
                    reading = _context_metadata(provider, payload)
                    if reading is None:
                        continue
                    data, provenance = reading
                    source = "context-claude"
                    event = dict(v=1, kind=kind, ts=now, provenance=provenance, data=data)
                line = (json.dumps(event, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
                if len(line) <= MAX_LINE_BYTES:
                    _deduplicated_append(home, source, line, data, now)
            except BaseException:
                pass
    except BaseException:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
