#!/usr/bin/env python3
"""Silent, metadata-only agy observer. Installation is a separate owner action."""
import fcntl
import ipaddress
import json
import os
import re
import signal
import stat
import sys
import time

MAX_INPUT_BYTES = 1048576
MAX_LINE_BYTES = 4096
MAX_FILE_BYTES = 1048576
APPEND_WAIT = 0.100
APPEND_ATTEMPTS = 201
APPEND_CEILING = 1.0
RETRY_SLEEP = 0.0005
# D10 is synchronous. Reserve half the harness's 1 s timeout for interpreter
# startup, unwinding and scheduling. This also bounds stdin and disk syscalls.
RUNTIME_BUDGET = 0.5


def _address_free(value):
    if not value.strip() or value != value.strip():
        return False
    # Bare integers and two/three-part numbers remain valid task ids.
    number = r"(?:0[xX][0-9A-Fa-f]+|[0-9]+)"
    if re.search(number + r"(?:\." + number + r"){3}", value):
        return False
    if "ipv6-literal" in value.lower():
        return False
    # Extend each maximal numeric run symmetrically with glued edge digits.
    # A left edge uses all trailing digits, even after punctuation or a space.
    # Only glued edges may be dropped: full five-part version labels stay valid.
    parts = re.split(r"[-_]", value)
    start = 0
    while start < len(parts):
        if re.fullmatch(r"[0-9]+", parts[start]) is None:
            start += 1
            continue
        stop = start + 1
        while stop < len(parts) and re.fullmatch(r"[0-9]+", parts[stop]) is not None:
            stop += 1
        left = re.search(r"([0-9]+)$", parts[start - 1]) if start else None
        right = re.match(r"[0-9]+", parts[stop]) if stop < len(parts) else None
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


def _text(value, pattern):
    return (isinstance(value, str) and re.fullmatch(pattern, value) is not None
            and _address_free(value))


def _id(value):
    return _text(value, r"[A-Za-z0-9._:-]{1,128}")


def _name(value):
    return _text(value, r"[A-Za-z0-9 ._:-]{1,64}")


def _reject_constant(value):
    raise ValueError("non-finite JSON number")


def _metadata(payload, environ):
    name = payload.get("hookEventName")
    if name not in ("PreToolUse", "PostToolUse", "Stop", "SessionStart"):
        return None
    session = payload.get("conversationId")
    if not _id(session):
        return None
    data = {"harness": "agy", "session_id": session, "hook_pid": os.getppid()}
    if name in ("PreToolUse", "PostToolUse"):
        tool = payload.get("toolCall")
        if not isinstance(tool, dict) or not _name(tool.get("name")) or not _id(tool.get("id")):
            return None
        kind = "tool.start" if name == "PreToolUse" else "tool.end"
        data.update(tool_name=tool["name"], tool_use_id=tool["id"])
        if name == "PostToolUse":
            error = payload.get("error", "")
            if isinstance(error, str):
                data["ok"] = not bool(error)
    elif name == "SessionStart":
        root = payload.get("rootConversationId")
        if not _id(root) or root == session:
            return None
        kind = "subagent.start"
        # A1's parent field is the observed root, not an immediate-parent claim.
        data.update(agent_id=session, parent=root)
    else:
        kind = "turn.stop"
        # Supplied research inventory, native turn.stop mapping: these are the
        # only reviewed termination reasons. Unknown values preserve uncertainty.
        outcomes = {"NO_TOOL_CALL": True, "ERROR": False}
        reason = payload.get("terminationReason")
        if isinstance(reason, str) and reason in outcomes:
            data.update(error_type=reason, ok=outcomes[reason])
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
            name = "agy-%s.jsonl" % session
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
                    return
                finally:
                    os.close(descriptor)
        finally:
            os.close(inbox)
    finally:
        os.close(root)


def _observe(stream=None, environ=None):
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


class _Deadline(BaseException):
    pass


def _expired(signum, frame):
    raise _Deadline()


def main(stream=None, environ=None):
    installed = False
    try:
        # Command hooks run in their own main thread on Linux and macOS.
        # An embedded caller with an existing timer is left untouched.
        if signal.getitimer(signal.ITIMER_REAL) != (0.0, 0.0):
            return 0
        previous = signal.signal(signal.SIGALRM, _expired)
        installed = True
        signal.setitimer(signal.ITIMER_REAL, RUNTIME_BUDGET)
        _observe(stream, environ)
    except BaseException:
        pass
    finally:
        if installed:
            try:
                try:
                    signal.setitimer(signal.ITIMER_REAL, 0)
                finally:
                    signal.signal(signal.SIGALRM, previous)
            except BaseException:
                pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
