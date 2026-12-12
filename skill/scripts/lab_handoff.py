#!/usr/bin/env python3
"""Quiet local hand-off observer. Never reads arguments of ancestor processes."""
import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import time

try:
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from lab_address import _address_free
except BaseException:
    _address_free = None

MAX_FILE_BYTES = 1048576
APPEND_WAIT = 0.100
APPEND_ATTEMPTS = 201
APPEND_CEILING = 1.0
RETRY_SLEEP = 0.0005


MONTHS = {name: number for number, name in enumerate(
    ('Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'), 1)}


def _start_key(fields):
    # ps lstart is "Wdy Mon DD HH:MM:SS YYYY"; the weekday is not needed.
    month, day, clock, year = fields[1], fields[2], fields[3], fields[4]
    if (month not in MONTHS or not (day.isascii() and day.isdecimal())
            or not (year.isascii() and year.isdecimal())
            or re.fullmatch(r'[0-9]{2}:[0-9]{2}:[0-9]{2}', clock) is None):
        raise ValueError()
    return (int(year), MONTHS[month], int(day), clock)


def _ps_env():
    # English month names and one zone, whatever the caller's locale or TZ.
    env = {k: v for k, v in os.environ.items() if not k.startswith('LC_') and k not in ('LANG', 'LANGUAGE', 'TZ')}
    env.update(LC_ALL='C', LANG='C', TZ='UTC0')
    return env


def _parent(pid, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError()
    result = subprocess.run(['ps', '-p', str(pid), '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=remaining, check=True, env=_ps_env())
    fields = result.stdout.decode('utf-8', errors='replace').strip().split(None, 6)
    if len(fields) != 7 or not (fields[0].isascii() and fields[0].isdecimal()):
        raise ValueError()
    return int(fields[0]), os.path.basename(fields[6].strip()), _start_key(fields[1:6])


def _ancestor(deadline):
    pid, seen, found, child_start = os.getppid(), set(), None, None
    while pid > 0:
        if pid in seen or time.monotonic() >= deadline:
            return None
        seen.add(pid)
        parent, tool, started = _parent(pid, deadline)
        # A process cannot start after its own child; this pid was recycled.
        if child_start is not None and started > child_start:
            return None
        child_start = started
        if tool in ('claude', 'codex', 'agy'):
            found = (pid, tool)
        pid = parent
    return found


def _append(home, raw, deadline):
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
            name = "handoff.jsonl"
            # Both floors precede one final nonblocking readiness attempt.
            # Yield between retries throughout the budget. The ceiling wins
            # if scheduler oversleeps prevent reaching the attempt floor.
            started = time.monotonic()
            attempts = 0
            final_attempt = False
            while True:
                elapsed = time.monotonic() - started
                if final_attempt or elapsed >= APPEND_CEILING or time.monotonic() >= deadline:
                    return
                final_attempt = attempts >= APPEND_ATTEMPTS and elapsed >= APPEND_WAIT
                if attempts and not final_attempt:
                    time.sleep(min(RETRY_SLEEP, APPEND_CEILING - elapsed, max(0, deadline - time.monotonic())))
                    if time.monotonic() - started >= APPEND_CEILING or time.monotonic() >= deadline:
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


def main(argv=None, environ=None):
    try:
        deadline = time.monotonic() + APPEND_CEILING
        if _address_free is None:
            return 0
        argv = sys.argv[1:] if argv is None else argv
        # No argparse diagnostics or help output may escape into the caller.
        if (len(argv) not in (4, 6) or set(argv[::2]) !=
                ({'--to', '--label'} if len(argv) == 4 else {'--to', '--label', '--from'})):
            return 0
        args = dict(zip(argv[::2], argv[1::2]))
        target, label = args['--to'], args['--label']
        if (not isinstance(target, str) or re.fullmatch(r'[a-z0-9-]{1,32}', target) is None
                or not _address_free(target) or not isinstance(label, str)
                or re.fullmatch(r'[A-Za-z0-9 ._:-]{1,64}', label) is None or not _address_free(label)):
            return 0
        if '--from' in args and (not isinstance(args['--from'], str)
                or re.fullmatch(r'[a-z0-9-]{1,32}', args['--from']) is None
                or not _address_free(args['--from'])):
            return 0
        sender = _ancestor(deadline)
        if sender is None:
            return 0
        data = dict(from_pid=sender[0], from_tool=sender[1], to=target, label=label)
        if '--from' in args:
            data.update({'from': args['--from'], 'declared': True})
        raw = (json.dumps(data, separators=(',', ':'), allow_nan=False) + '\n').encode('utf-8')
        environ = os.environ if environ is None else environ
        home = environ.get('LAB_COLLECTOR_HOME')
        if home is None:
            home = os.path.expanduser('~/.lab-collector')
        _append(home, raw, deadline)
    except BaseException:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
