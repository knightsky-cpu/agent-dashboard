#!/usr/bin/env python3
"""Silent, metadata-only agy observer. Installation is a separate owner action."""
import fcntl
import json
import os
import re
import signal
import stat
import sys
import time

try:
    # Isolated command hooks trust only their own installed module directory.
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from lab_address import _address_free
except BaseException:
    _address_free = None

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
        if _address_free is None:
            return 0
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
