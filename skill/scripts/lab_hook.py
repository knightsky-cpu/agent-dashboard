#!/usr/bin/env python3
"""Silent, metadata-only observer. Installation is a separate owner action."""
import fcntl
import ipaddress
import json
import math
import os
import re
import stat
import sys
import time

MAX_INPUT_BYTES = 1048576
MAX_LINE_BYTES = 4096
MAX_FILE_BYTES = 1048576
APPEND_ATTEMPTS = 201
RETRY_SLEEP = 0.0005


def _address_free(value):
    if not value.strip() or value != value.strip():
        return False
    # Refuse four numeric parts anywhere, including hex and leading-zero forms.
    # Bare integers and two/three-part numbers are valid task ids, intentionally.
    number = r"(?:0[xX][0-9A-Fa-f]+|[0-9]+)"
    if re.search(number + r"(?:\." + number + r"){3}", value):
        return False
    parts = re.split(r"[\s\[\]/]+", value)
    for part in list(parts):
        # Scan at label join boundaries; the split above handles whitespace,
        # brackets and slashes. Do not backtrack to a shorter hex/colon run.
        if re.search(r"(?<![0-9A-Fa-f])(?:[0-9A-Fa-f]{1,2}-){5}[0-9A-Fa-f]{1,2}(?![0-9A-Fa-f])", part):
            return False
        for match in re.finditer(r"(?:^|[-_.:])([0-9A-Fa-f:.]+(?:%[A-Za-z0-9_.-]+)?)"
                                 r"(?![0-9A-Fa-f:.%])(?=$|[-_A-Za-z])", part):
            run = match.group(1)
            parts.append(run)
            # A leading hex label may be joined by a dot or colon. Keep the
            # full run too, since removing a leading colon can hide IPv6 ::.
            parts.extend(run[index + 1:] for index, char in enumerate(run) if char in ".:")
    for part in parts:
        pending, checked = [part], set()
        while pending:
            candidate = pending.pop()
            if not candidate or candidate in checked:
                continue
            checked.add(candidate)
            if (re.fullmatch(r"(?:[0-9A-Fa-f]{1,2}:){5}[0-9A-Fa-f]{1,2}", candidate)
                    or re.fullmatch(r"(?:[0-9A-Fa-f]{2}-){5}[0-9A-Fa-f]{2}", candidate)
                    or re.fullmatch(r"[0-9A-Fa-f]{4}(?:\.[0-9A-Fa-f]{4}){2}", candidate)):
                return False
            try:
                ipaddress.IPv6Address(candidate)
            except ValueError:
                pass
            else:
                return False
            # Check the original too: stripping a port from ::1 hides its address.
            # Try each removal in any order, including a dangling port colon.
            pending.extend((candidate.rstrip("."), candidate.split("%", 1)[0],
                            re.sub(r":[0-9]*$", "", candidate)))
    return True


def _text(value, pattern):
    return (isinstance(value, str) and re.fullmatch(pattern, value) is not None
            and _address_free(value))


def _id(value):
    return _text(value, r"[A-Za-z0-9._:-]{1,128}")


def _name(value):
    return _text(value, r"[A-Za-z0-9 ._:-]{1,64}")


def _recipient(value):
    return _text(value, r"[A-Za-z0-9._:-]{1,64}(?: \[[A-Fa-f0-9]{4,16}\])?")


def _duration(value):
    return type(value) in (int, float) and 0 <= value <= 86400000 and math.isfinite(value)


def _reject_constant(value):
    raise ValueError("non-finite JSON number")


def _metadata(payload, environ):
    name = payload.get("hook_event_name")
    kinds = {"PreToolUse": "tool.start", "PostToolUse": "tool.end", "PostToolUseFailure": "tool.end",
             "SubagentStart": "subagent.start", "SubagentStop": "subagent.stop",
             "PermissionRequest": "approval.wait", "Notification": "approval.wait",
             "TaskCreated": "task.create", "TaskCompleted": "task.done", "Stop": "turn.stop",
             "StopFailure": "turn.stop", "PreCompact": "compaction"}
    kind = kinds.get(name)
    if kind is None or (name == "Notification" and payload.get("notification_type") != "permission_prompt"):
        return None
    data = {"harness": "claude", "session_id": payload.get("session_id"), "hook_pid": os.getppid()}
    checks = {"session_id": _id}
    optional = {"agent_id": _id}
    if kind in ("tool.start", "tool.end"):
        checks.update(tool_name=_name, tool_use_id=_id)
        if name == "PreToolUse" and payload.get("tool_name") == "SendMessage":
            tool_input = payload.get("tool_input")
            recipient = tool_input.get("to") if isinstance(tool_input, dict) else None
            if _recipient(recipient):
                kind = "message.send"
                checks = dict(session_id=_id, tool_use_id=_id, recipient=_recipient)
                data["recipient"] = recipient
        if kind == "tool.end":
            data["ok"] = name == "PostToolUse"
            optional["duration_ms"] = _duration
    elif kind in ("subagent.start", "subagent.stop"):
        checks.update(agent_id=_id, agent_type=_name)
    elif kind == "approval.wait":
        optional["tool_name"] = _name
    elif kind in ("task.create", "task.done"):
        checks["task_id"] = _id
        optional["teammate_name"] = _name
    elif kind == "turn.stop":
        data["ok"] = name == "Stop"
        optional["error_type"] = lambda value: _text(value, r"[A-Za-z0-9_-]{1,64}")
    elif kind == "compaction":
        checks["trigger"] = lambda value: value in ("manual", "auto")
        optional = {}
    for key, check in checks.items():
        value = data.get(key) if key == "recipient" else payload.get(key)
        if not check(value):
            return None
        data[key] = value
    for key, check in optional.items():
        value = payload.get(key)
        if check(value):
            data[key] = value
    lab = {}
    for source, target, check in (("LAB_AGENT_ID", "agent_id", _id), ("LAB_ROLE", "role", _name),
                                  ("LAB_TASK_ID", "task_id", _id), ("LAB_PARENT_AGENT", "parent", _id)):
        if check(environ.get(source)):
            lab[target] = environ[source]
    if lab:
        data["lab"] = lab
    return {"v": 1, "kind": kind, "ts": float(round(time.time(), 3)), "data": data}


def _append(home, session, raw):
    os.makedirs(home, mode=0o700, exist_ok=True)
    root = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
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
            name = "claude-%s.jsonl" % session
            # At most 200 half-ms sleeps (100 ms requested wait), for contention
            # and retirement races alike. Never wait on a blocking flock.
            for attempt in range(APPEND_ATTEMPTS):
                if attempt:
                    time.sleep(RETRY_SLEEP)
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
                    return
                finally:
                    os.close(descriptor)
        finally:
            os.close(inbox)
    finally:
        os.close(root)


def main(stream=None, environ=None):
    try:
        stream = sys.stdin.buffer if stream is None else stream
        environ = os.environ if environ is None else environ
        raw = stream.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            return 0
        payload = json.loads(raw, parse_constant=_reject_constant)
        if not isinstance(payload, dict):
            return 0
        event = _metadata(payload, environ)
        if event is None:
            return 0
        raw = (json.dumps(event, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
        if len(raw) <= MAX_LINE_BYTES:
            home = environ.get("LAB_COLLECTOR_HOME")
            if home is None:
                home = os.path.expanduser("~/.lab-collector")
            _append(home, event["data"]["session_id"], raw)
    except BaseException:
        # An observer failure must never become a harness failure or print content.
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
