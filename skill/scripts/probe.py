#!/usr/bin/env python3
"""Read-only probe of one machine: CPU load, memory, and running agent CLI processes.

Runs locally (python3 -I probe.py) or remotely with its source piped over ssh
(ssh HOST python3 -I - < probe.py). Prints one JSON object. It only reads:
sysctl / memory_pressure / /proc, ps, lsof or /proc/PID/cwd, tmux list-panes,
and the Claude session register (~/.claude/sessions/*.json, never *.key). For activity it
also reads the names of files each agy or Codex process holds open (/proc/PID/fd or lsof),
the modification time of Codex's own session log, and the timestamps at the start of the
last lines of agy's own log; never any log's text.
It never signals, stops or changes anything, and it never prints command lines,
full paths or user names: a process is reported by tool, a short label, uptime,
CPU and memory only.

CPU is live: each process's CPU time is read twice, SAMPLE seconds apart, and the
figure is the share of one core used in between (on Linux from /proc/PID/stat, on
macOS from ps's cumulative time), not ps's lifetime or decayed average. An agent's
figures cover its whole process tree: the agent itself plus every process it
started (tests, tools, servers), each counted once, under its topmost agent.
A process that detached from its agent (reparented to init) is not counted.
"""
import glob
import hashlib
import ipaddress
import json
import math
import os
import platform
import re
import selectors
import shutil
import subprocess
import sys
import stat
import threading
import time
import unicodedata

AGENT_TOOLS = {"claude", "codex", "agy"}
HELPERS = 400
HOME = os.path.expanduser("~")
HOMES = {HOME, os.path.realpath(HOME)}
USER_NAMES = {os.path.basename(h) for h in HOMES}
SAMPLE = 1.5


# Keep this helper identical to lab_address.py: the probe also runs as standalone
# source over stdin, where importing a sibling module is not available.
def _address_free(value):
    if not value.strip() or value != value.strip():
        return False
    # Bare integers and two/three-part numbers remain valid task ids.
    number = r"(?:0[xX][0-9A-Fa-f]+|[0-9]+)"
    if re.search(number + r"(?:\." + number + r"){3}", value):
        return False
    # Mixed dotted/hostname separators are addresses too. Keep numeric parts
    # whole, so dotted releases such as 1.2.3-rc1 remain ordinary labels.
    for match in re.finditer(r"(?<![0-9])(?=([0-9]+(?:[._-][0-9]+){3})(?![0-9]))", value):
        candidate = match.group(1)
        if ("." in candidate and ("-" in candidate or "_" in candidate)
                and all(int(part) <= 255 for part in re.split(r"[._-]", candidate))):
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


SH_MAX_BYTES = 4 * 1024 * 1024  # a tool's output is read up to this many bytes, then it is killed


def sh(cmd, timeout=15, partial=False):
    process = None
    try:
        deadline = time.monotonic() + timeout
        process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        output = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    return ""
                chunk = os.read(process.stdout.fileno(), min(65536, SH_MAX_BYTES + 1 - len(output)))
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > SH_MAX_BYTES:
                    return ""
        code = process.wait(timeout=max(0.1, deadline - time.monotonic()))
        return bytes(output).decode("utf-8", "replace") if (code == 0 or partial) else ""
    except (OSError, ValueError, UnicodeError, subprocess.TimeoutExpired):
        return ""
    finally:
        if process is not None:
            try:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass
            finally:
                process.stdout.close()


def metrics_darwin():
    cores = int(sh(["sysctl", "-n", "hw.ncpu"]).strip())
    loads = [float(x) for x in re.findall(r"[\d.]+", sh(["sysctl", "-n", "vm.loadavg"]))[:3]]
    total = int(sh(["sysctl", "-n", "hw.memsize"]).strip())
    try:
        level = int(sh(["sysctl", "-n", "kern.memorystatus_level"]).strip())
    except ValueError:
        level = -1
    if 0 <= level <= 100:
        pct = 100 - level
        note = "from memory status level"
    else:
        m = re.search(r"free percentage:\s*(\d+)%", sh(["memory_pressure"], timeout=20))
        pct = None if not m else 100 - int(m.group(1))
        note = "from memory pressure"
    return {"ok": True, "cores": cores, "load": loads, "mem_total": total,
            "mem_used": None if pct is None else round(total * pct / 100),
            "mem_used_pct": pct, "mem_note": note}


def metrics_linux():
    cores = os.cpu_count() or 1
    with open("/proc/loadavg") as f:
        loads = [float(x) for x in f.read().split()[:3]]
    info = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, _, v = line.partition(":")
            info[k] = int(v.split()[0]) * 1024
    total = info["MemTotal"]
    used = total - info.get("MemAvailable", info.get("MemFree", 0))
    return {"ok": True, "cores": cores, "load": loads, "mem_total": total,
            "mem_used": used, "mem_used_pct": round(used * 100 / total),
            "mem_note": "total minus available"}


def etime_seconds(text):
    days, _, rest = text.strip().rpartition("-")
    parts = [int(p) for p in rest.split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    h, m, s = parts
    return (int(days) if days else 0) * 86400 + h * 3600 + m * 60 + s


def cputime_seconds(text):
    """ps's cumulative CPU time: [[DD-]HH:]MM:SS[.ss]."""
    days, _, rest = text.strip().rpartition("-")
    parts = rest.split(":")
    secs = float(parts[-1])
    mult = 60
    for p in reversed(parts[:-1]):
        secs += int(p) * mult
        mult *= 60
    return (int(days) if days else 0) * 86400 + secs


def cpu_times_linux():
    tick = os.sysconf("SC_CLK_TCK") or 100
    out = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat") as f:
                fields = f.read().rpartition(")")[2].split()
            out[int(name)] = (int(fields[11]) + int(fields[12])) / tick
        except (OSError, ValueError, IndexError):
            continue
    return out


def cpu_times_darwin():
    out = {}
    for line in sh(["ps", "-A", "-o", "pid=,time="]).splitlines():
        bits = line.split()
        if len(bits) == 2:
            try:
                out[int(bits[0])] = cputime_seconds(bits[1])
            except ValueError:
                continue
    return out


def live_cpu(darwin):
    """Percent of one core each process used over the last SAMPLE seconds.

    The same window also samples per-core CPU ticks and network byte counters for system_detail."""
    read = cpu_times_darwin if darwin else cpu_times_linux
    first, t0 = read(), time.monotonic()
    SAMPLED["ticks0"], SAMPLED["net0"] = core_ticks(darwin), net_bytes(darwin)
    time.sleep(SAMPLE)
    second, t1 = read(), time.monotonic()
    SAMPLED["ticks1"], SAMPLED["net1"] = core_ticks(darwin), net_bytes(darwin)
    span = max(t1 - t0, 0.1)
    SAMPLED["span"] = span
    return {pid: max(0.0, (used - first[pid]) * 100 / span)
            for pid, used in second.items() if pid in first}


def process_table(darwin):
    live = live_cpu(darwin)
    rows = {}
    for line in sh(["ps", "-A", "-o", "pid=,ppid=,etime=,rss=,comm="]).splitlines():
        bits = line.split(None, 4)
        if len(bits) < 5:
            continue
        pid, ppid, et, rss, comm = bits
        try:
            rows[int(pid)] = {"ppid": int(ppid), "up": etime_seconds(et), "cpu": live.get(int(pid), 0.0),
                              "rss": int(rss) * 1024, "tool": os.path.basename(comm.strip())}
        except ValueError:
            continue
    return rows


def cwd_names(pids, darwin):
    out = {}
    if not pids:
        return out
    if darwin:
        cur = None
        text = sh(["lsof", "-a", "-d", "cwd", "-p", ",".join(str(p) for p in pids), "-Fpn"], timeout=20, partial=True)
        for line in text.splitlines():
            if line.startswith("p"):
                cur = int(line[1:])
            elif line.startswith("n") and cur is not None:
                out[cur] = line[1:]
    else:
        for p in pids:
            try:
                out[p] = os.readlink(f"/proc/{p}/cwd")
            except OSError:
                pass
    return out


# Worktree discovery reads only Git's location files, HEAD and branch files.
# Questions those cannot answer go to GitFacts, which runs git read-only (BC3).
# Directory descriptors plus NOFOLLOW keep symlinks (including racing parents)
# out of metadata reads. Paths remain local; only hashes and vetted names leave.
def _wt_dir(path):
    if not os.path.isabs(path):
        raise ValueError("relative directory")
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.split("/"):
            if not part:
                continue
            if part in (".", ".."):
                raise ValueError("unsafe directory")
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                            dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            if not os.fstat(descriptor).st_mode & 0o555:
                raise ValueError("unreadable directory")
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _wt_read(path, private=False, limit=4096):
    directory = _wt_dir(os.path.dirname(path))
    try:
        descriptor = os.open(os.path.basename(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                             dir_fd=directory)
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                raise ValueError("invalid metadata file")
            if private and (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600):
                raise ValueError("invalid roots permissions")
            content = os.read(descriptor, limit)
            if os.fstat(descriptor).st_size > limit:
                raise ValueError("metadata grew")
            text = content.decode("utf-8")
            return (text[:-1] if text.endswith("\n") else text), info.st_mtime
        finally:
            os.close(descriptor)
    finally:
        os.close(directory)


# BC4 (owner, 2026-12-11): git's own records of each move of a trunk. Read
# here, by this program, with no link followed; nothing of a line is kept or sent
# but its two ids, its time and, for deciding, the start of its message.
REFLOG_BYTES = 256 * 1024
REFLOG_LINE = 4096
REFLOG_LINES = 150
REFLOG_AGE = 90 * 86400
REFLOG_AHEAD = 60
_REFLOG_HEAD = re.compile(r"([0-9a-f]{40}) ([0-9a-f]{40}) .*? ([0-9]{1,12}) [+-][0-9]{4}")


def _reflog_lines(common, ref, now):
    """[(old, new, at, message)], newest first; [] when there is no record.

    Only the newest REFLOG_LINES good lines of the last REFLOG_BYTES. A file
    that is not a regular one of this user's, or is reached through a link,
    is an error.
    """
    path = os.path.join(common, "logs", ref)
    try:
        directory = _wt_dir(os.path.dirname(path))
    except FileNotFoundError:
        return []
    except OSError as exc:
        raise ValueError("unsafe records folder") from exc
    try:
        try:
            descriptor = os.open(os.path.basename(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                 dir_fd=directory)
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise ValueError("unsafe records file") from exc
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
                raise ValueError("invalid records file")
            start = max(0, info.st_size - REFLOG_BYTES)
            content = os.pread(descriptor, REFLOG_BYTES, start)
        finally:
            os.close(descriptor)
    finally:
        os.close(directory)
    raw = content.split(b"\n")
    if start:
        raw = raw[1:]
    found = []
    for item in reversed(raw):
        if len(found) == REFLOG_LINES:
            break
        if not item or len(item) > REFLOG_LINE:
            continue
        try:
            text = item.decode("utf-8")
        except UnicodeError:
            continue
        head, tab, message = text.partition("\t")
        match = _REFLOG_HEAD.fullmatch(head)
        if not tab or match is None:
            continue
        at = int(match.group(3))
        if not now - REFLOG_AGE <= at <= now + REFLOG_AHEAD:
            continue
        found.append((match.group(1), match.group(2), at, message))
    return found


def _reflog_copy(source):
    """A trunk on another repository: the work in it was put together there."""
    source = source.lstrip("+")
    return "/" in source and source.rsplit("/", 1)[1] in TRUNK_NAMES


def _reflog_made(remote_ref, message):
    """Does this record say the work was put together on this machine?

    An allow-list: a record not recognised says no. On the copy of the
    remote's trunk, only sending counts.
    """
    if remote_ref:
        return message == "update by push"
    command = message.split(": ", 1)[0]
    words = command.split(" ")
    verb = words[0]
    if verb in ("commit", "cherry-pick", "revert", "am") and (message.startswith(verb + ":")
                                                               or message.startswith(verb + " (")):
        return True
    if command == "rebase (finish)":
        return True
    args = [word for word in words[1:] if word and not word.startswith("-") and not word.startswith("(")]
    if verb == "merge":
        return len(args) == 1 and not _reflog_copy(args[0])
    if verb == "fetch":
        specs = [word for word in args if ":" in word]
        return bool(specs) and not _reflog_copy(specs[-1].split(":", 1)[0]) and (
            specs[-1].split(":", 1)[0].lstrip("+") not in TRUNK_NAMES or args[0] == ".")
    if verb == "pull":
        return len(args) >= 2 and args[-1].lstrip("+") not in TRUNK_NAMES and not _reflog_copy(args[-1])
    return False


def _reflog_sent(remote_ref, message):
    """Did this machine send the work to the remote's trunk?"""
    return remote_ref and message == "update by push"


def _wt_name(value):
    return (isinstance(value, str) and value not in (".", "..") and ".." not in value
            and re.fullmatch(r"[A-Za-z0-9._ -]{1,64}", value) is not None)


def _wt_path(text, base):
    if not text or any(ord(char) < 32 or ord(char) == 127 for char in text):
        raise ValueError("invalid location")
    return "/" + os.path.normpath(text if os.path.isabs(text) else os.path.join(base, text)).lstrip("/")


def _wt_pointer(root):
    text, _ = _wt_read(os.path.join(root, ".git"))
    if not text.startswith("gitdir: "):
        raise ValueError("invalid gitdir")
    return _wt_path(text[8:], root)


def _wt_metadata(root):
    marker = os.path.join(root, ".git")
    info = os.lstat(marker)
    if stat.S_ISDIR(info.st_mode):
        descriptor = _wt_dir(marker)
        os.close(descriptor)
        return marker, marker
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("invalid git marker")
    admin = _wt_pointer(root)
    common = os.path.dirname(os.path.dirname(admin))
    # Only the standard linked-worktree layout establishes a repository boundary.
    if (os.path.basename(common) != ".git" or os.path.basename(os.path.dirname(admin)) != "worktrees"
            or not _wt_name(os.path.basename(admin))):
        raise ValueError("external gitdir")
    text, _ = _wt_read(os.path.join(admin, "commondir"))
    if _wt_path(text, admin) != common:
        raise ValueError("external commondir")
    backlink, _ = _wt_read(os.path.join(admin, "gitdir"))
    if _wt_path(backlink, admin) != marker:
        raise ValueError("mismatched backlink")
    return common, admin


def _wt_refs(common, refs, strict=False):
    """{ref: commit} for these refs only; never resolve symbolic refs or objects.

    With strict, a packed-refs file that is there but cannot be read is an error.
    """
    found, packed = {}, None
    for ref in refs:
        try:
            text, _ = _wt_read(os.path.join(common, ref))
            if re.fullmatch(r'[0-9a-f]{40}', text):
                found[ref] = text
        except FileNotFoundError:
            if packed is None:
                try:
                    packed = _wt_read(os.path.join(common, 'packed-refs'), limit=256 * 1024)[0].split('\n')
                except (OSError, ValueError, UnicodeError) as exc:
                    if strict and not isinstance(exc, FileNotFoundError):
                        raise
                    packed = []
            matches = [line[:40] for line in packed if re.fullmatch(r'[0-9a-f]{40} ' + re.escape(ref), line)]
            if len(matches) == 1:
                found[ref] = matches[0]
        except (OSError, ValueError, UnicodeError):
            pass
    return found


def _wt_ref(common, branch):
    ref = 'refs/heads/' + branch
    commit = _wt_refs(common, [ref]).get(ref)
    return commit and commit[:7]


TRUNK_NAMES = ("main", "master", "trunk", "develop")
WT_TRUNKS = [place + name for place in ("refs/heads/", "refs/remotes/origin/") for name in TRUNK_NAMES]


def _wt_trunk(common):
    """The trunks' commits, or None when git's files cannot say."""
    try:
        return list(dict.fromkeys(_wt_refs(common, WT_TRUNKS, strict=True).values()))
    except (OSError, ValueError, UnicodeError):
        # Too many packed branches, say. A trunk with a file of its own will do.
        return list(dict.fromkeys(_wt_refs(common, WT_TRUNKS).values())) or None


# BC3 (owner, 2026-12-11): read-only git, on a worker thread. Configuration that
# could start a program, take a lock or reach a network is switched off, and
# only the short codes below ever leave the machine.
GIT = "/usr/bin/git"
GIT_SECONDS = 5
GIT_BUDGET = 60
GIT_BYTES = 256 * 1024
GIT_TRUNK = 64
GIT_RETRY = 60
GIT_RETRY_MOST = 3600
GIT_BATCH = 16
# BC4: where work entered the trunk, after BC3's answer and never at its cost.
GIT_EXTRA_SECONDS = 20
GIT_EXTRA_COMMANDS = 300
GIT_EXTRA_IDS = 200000  # commits held in the record cache before it starts again
GIT_OWN = 5000
GIT_RECENT = 3 * 86400


def _git_command(common, args):
    return ([GIT, "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
             "-c", "protocol.allow=never", "-c", "core.bigFileThreshold=1m"] + args,
            {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/nonexistent", "GIT_DIR": common,
             "GIT_INDEX_FILE": "/nonexistent/index", "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1",
             "GIT_NO_REPLACE_OBJECTS": "1", "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "none"})


class GitStopped(Exception):
    """Git was stopped, not refused: the same question may well work later."""


def _git(common, *stages, **options):
    """Run one read-only git command, or a pipe of them. Any doubt is an error."""
    feed = options.get("feed", "").encode("ascii")
    running = options.get("running", [])
    def stop():
        for process in running:
            try:
                process.kill()
            except OSError:
                pass
    timer = threading.Timer(GIT_SECONDS, stop)
    timer.daemon = True
    try:
        source = subprocess.PIPE
        for args in stages:
            command, env = _git_command(common, args)
            running.append(subprocess.Popen(command, env=env, cwd=common, stdin=source,
                                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL))
            if source is not subprocess.PIPE:
                source.close()
            source = running[-1].stdout
        timer.start()
        with running[0].stdin as writer:
            try:
                writer.write(feed)
            except BrokenPipeError:
                pass
        output = source.read(GIT_BYTES + 1)
        if len(output) > GIT_BYTES:
            raise ValueError("git result too large")
        ends = [process.wait() for process in running]
        if any(end < 0 for end in ends):
            raise GitStopped()
        if any(ends):
            raise ValueError("git failed")
        return output.decode("ascii")
    finally:
        timer.cancel()
        stop()
        for process in running:
            for stream in (process.stdin, process.stdout):
                try:
                    stream.close()
                except (OSError, AttributeError):
                    pass
            process.wait()
        del running[:]


class GitFacts:
    """Cached answers from git. lookup() never blocks; step() does the work."""

    def __init__(self, clock=time.monotonic, wall=time.time, thread=True):
        self.clock, self.wall = clock, wall
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.closed = False
        self.repos = {}
        self.pending = []
        # BC4's memory: each record line's answer, and each head's base, by their ids.
        self.lines = {}
        self.line_ids = 0
        self.bases = {}
        self.running = []
        # Sampling-loop memory only, never written anywhere: where agents worked.
        self.places = {}
        self.times = {}
        self.stays = {}
        if thread:
            threading.Thread(target=self._work, name="git-facts", daemon=True).start()

    def remember(self, path):
        self.places[path] = self.clock()

    def remembered(self):
        now = self.clock()
        self.places = {path: at for path, at in self.places.items() if now - at <= 86400}
        return list(self.places)

    def touch(self, identities):
        now = self.clock()
        self.times = {name: pair for name, pair in self.times.items() if now - pair[1] <= 60}
        self.stays = {name: at for name, at in self.stays.items() if now - at <= 600}
        for name in identities:
            first, last = self.times.get(name, (now, now))[:2]
            # Glances more than a minute apart are not a stay.
            first = first if now - last <= 60 else now
            self.times[name] = (first, now)
            if now - first >= 30:
                self.stays[name] = now

    def active(self, identity):
        return self.clock() - self.stays.get(identity, -math.inf) <= 600

    def keep(self, commons):
        with self.lock:
            self.repos = {common: known for common, known in self.repos.items() if common in commons}
            self.lines = {key: value for key, value in self.lines.items() if key[0] in commons}
            self.line_ids = sum(1 + len(value) for value in self.lines.values())
            self.bases = {key: value for key, value in self.bases.items() if key[0] in commons}
            self.pending = [item for item in self.pending if item[0] in self.repos]

    def lookup(self, common, heads, trunk):
        """(project, main_codes, {head: (code, work)}) as far as it is known now.

        A trunk of None is one that could not be read: the last one stands.
        """
        heads = [h for h in heads if h]
        with self.lock:
            known = self.repos.setdefault(common, {"project": None, "trunk": None, "main": None, "codes": {},
                                                   "own": {}, "retry": None, "wait": GIT_RETRY,
                                                   "entered": None, "bases": {}, "extra_retry": None,
                                                   "extra_wait": GIT_RETRY})
            trunk = known["trunk"] if trunk is None else trunk
            answers = {head: (known["codes"][head], self._standing(known, head))
                       for head in heads if head in known["own"] and head in known["codes"]}
            stale = (known["retry"] is not None or known["trunk"] != trunk or len(answers) < len(set(heads))
                     or (known["extra_retry"] is not None and self.clock() >= known["extra_retry"]))
            if stale and trunk is not None and (known["retry"] is None or self.clock() >= known["retry"]):
                # A newer question takes the older one's place in the queue.
                places = [index for index, item in enumerate(self.pending) if item[0] == common]
                if places:
                    self.pending[places[0]] = (common, heads, trunk)
                else:
                    self.pending.append((common, heads, trunk))
                self.wake.set()
            return known["project"], known["main"], answers

    def _standing(self, known, head):
        """Where a head stands against the trunk: new, in, ahead or old; None without a trunk."""
        own = known["own"][head]
        if not known["trunk"]:
            return None
        if head in known["trunk"]:
            return "new"
        if own is None or known["codes"][head] in known["main"]:
            return "in"
        return "ahead" if self.wall() - own < GIT_RECENT else "old"

    def step(self):
        """Answer one queued question. False when there is nothing to do."""
        with self.lock:
            if not self.pending:
                return False
            common, heads, trunk = self.pending.pop(0)
            known = dict(self.repos[common])
        try:
            found, whole = self._ask(common, heads, trunk, known["codes"],
                                     known["project"] if known["trunk"] == trunk else None)
            found["trunk"] = trunk
        except Exception:
            found, whole = {}, False
        if whole:
            found.update(retry=None, wait=GIT_RETRY)
        else:
            found.update(retry=self.clock() + known["wait"], wait=min(GIT_RETRY_MOST, known["wait"] * 2))
        newest = found.pop("newest", None)
        with self.lock:
            if common in self.repos:
                self.repos[common].update(found)
        if newest is not None:
            self._step_extra(common, heads, trunk, found, newest)
        return True

    def extra(self, common, heads):
        """BC4's (entered, {head: base}) as far as known now; never blocks."""
        with self.lock:
            known = self.repos.get(common, {})
            bases = known.get("bases", {})
            return known.get("entered"), {head: bases.get(head) for head in heads}

    def _step_extra(self, common, heads, trunk, found, newest):
        """BC4's work for one question. Whatever happens, BC3's answer stands."""
        main = set(found.get("main") or ())
        wanted = {commit: found["codes"][commit] for commit in newest
                  if commit in found["codes"] and found["codes"][commit] in main}
        try:
            entered, bases, complete, moved = self._extra(common, [h for h in heads if h], trunk, wanted)
        except Exception:
            entered, bases, complete, moved = None, {}, False, False
        with self.lock:
            if self.line_ids > GIT_EXTRA_IDS:
                self.lines.clear()
                self.line_ids = 0
            if len(self.bases) > GIT_EXTRA_IDS:
                self.bases.clear()
            known = self.repos.get(common)
            if known is None:
                return
            if complete:
                known.update(entered=entered, bases=bases, extra_retry=None, extra_wait=GIT_RETRY)
            else:
                # A round that got further comes back in a minute; one that did not
                # waits longer each time, up to an hour, like BC3.
                known["bases"] = dict(known["bases"], **bases)
                if moved:
                    known["extra_wait"] = GIT_RETRY
                known["extra_retry"] = self.clock() + known["extra_wait"]
                if not moved:
                    known["extra_wait"] = min(GIT_RETRY_MOST, known["extra_wait"] * 2)

    def _extra(self, common, heads, trunk, wanted):
        """(entered, {head: base}, complete, moved): moved when this round learned something new."""
        if os.path.lexists(os.path.join(common, "reftable")):
            return None, {}, True, False
        deadline, spent, moved = self.clock() + GIT_EXTRA_SECONDS, [0], [False]
        def run(args):
            if spent[0] >= GIT_EXTRA_COMMANDS or self.clock() >= deadline:
                raise GitStopped()
            spent[0] += 1
            moved[0] = True
            return self._run(common, args)
        records, sent, seen, bases, unsafe = {}, set(), False, {}, False
        try:
            # Bases first: a few questions, and the ones a new job needs.
            for head in sorted(set(heads)):
                if head in wanted:
                    bases[head] = wanted[head]
                    continue
                found = set()
                for tip in trunk:
                    # Git's own answer per head and tip, never what one question wanted of it.
                    key = (common, head, tip)
                    with self.lock:
                        answer = self.bases.get(key)
                    if answer is None:
                        try:
                            answer = run(["merge-base", head, tip]).strip()
                        except ValueError:
                            answer = ""
                        with self.lock:
                            self.bases[key] = answer
                    if answer:
                        found.add(answer)
                found = sorted(found.intersection(wanted))
                if len(found) > 1:
                    # Git says which is newest: none of the others comes after it.
                    order = (common,) + tuple(found)
                    with self.lock:
                        newest = self.bases.get(order)
                    if newest is None:
                        newest = run(["rev-list", "-n", "1", "--topo-order"] + found + ["--"]).strip()
                        with self.lock:
                            self.bases[order] = newest
                    found = [newest] if newest in found else []
                bases[head] = wanted[found[0]] if found else None
            for ref in sorted(_wt_refs(common, WT_TRUNKS)):
                remote = ref.startswith("refs/remotes/")
                try:
                    lines = _reflog_lines(common, ref, self.wall())
                except ValueError:
                    unsafe = True  # records that are not safe to read: none, and no retry
                    break
                # Every line in the window, oldest records included: a reset away and back
                # must not hide where the work was first made. Each is asked about once.
                for old, new, at, message in lines:
                    seen = True
                    if old == new:
                        continue
                    with self.lock:
                        taken = self.lines.get((common, old, new))
                    if taken is None:
                        try:
                            taken = self._taken(run, old, new)
                        except ValueError:
                            taken = frozenset()  # an object git no longer has
                        with self.lock:
                            self.lines[(common, old, new)] = taken
                            self.line_ids += 1 + len(taken)
                    made = _reflog_made(remote, message)
                    for commit in taken.intersection(wanted):
                        before = records.get(commit)
                        if before is None or at < before[0] or (at == before[0] and made and not before[1]):
                            records[commit] = (at, made)
                        if _reflog_sent(remote, message):
                            sent.add(commit)
        except GitStopped:
            return None, bases, False, moved[0]
        if unsafe or not seen:
            return None, bases, True, moved[0]
        chosen = {}
        for commit, (at, made) in records.items():
            code, before = wanted[commit], chosen.get(wanted[commit])
            if before is None or at < before[1] or (at == before[1] and made and not before[2]):
                chosen[code] = [code, at, made, False]
        for commit in sent.intersection(records):
            chosen[wanted[commit]][3] = True
        return [chosen[code] for code in sorted(chosen)], bases, True, moved[0]

    def _taken(self, run, old, new):
        """The commits one record took into the trunk: its first-parent line and merged tips."""
        args = ["rev-list", "--first-parent", "--parents", "-n", "200", new]
        if old != "0" * 40:
            args.append("^" + old)
        taken = set()
        for line in run(args + ["--"]).splitlines():
            ids = line.split(" ")
            if any(re.fullmatch(r"[0-9a-f]{40}", name) is None for name in ids):
                raise ValueError("invalid commit")
            taken.update(ids[:1] + ids[2:])
        return frozenset(taken)

    def _work(self):
        while not self.closed:
            self.wake.wait()
            self.wake.clear()
            while not self.closed and self.step():
                pass

    def close(self):
        self.closed = True
        self.wake.set()
        for process in list(self.running):
            try:
                process.kill()
            except OSError:
                pass

    def _run(self, common, *stages, **options):
        if self.closed:
            raise GitStopped()
        return _git(common, *stages, running=self.running, **options)

    def _ask(self, common, heads, trunk, codes, project):
        """(answers, whether they are all there)"""
        if os.lstat(common).st_uid != os.geteuid():
            raise ValueError("another user's repository")
        if os.path.lexists(os.path.join(common, "commondir")):
            raise ValueError("a repository somewhere else")
        started = self.clock()
        parents, times = {}, {}
        def commits(args):
            order = []
            for line in self._run(common, ["rev-list", "--timestamp", "--parents"] + args).splitlines():
                when, ids = line.split(" ")[0], line.split(" ")[1:]
                if not ids or any(re.fullmatch(r"[0-9a-f]{40}", name) is None for name in ids):
                    raise ValueError("invalid commit")
                times[ids[0]], parents[ids[0]] = int(when), ids[1:]
                order.append(ids[0])
            return order
        lines = [commits(["--first-parent", "-n", str(GIT_TRUNK), start, "--"]) for start in trunk]
        rows = [[name for commit in line for name in [commit] + parents[commit][1:]] for line in lines]
        newest = [row[index] for index in range(max(map(len, rows), default=0)) for row in rows if index < len(row)]
        newest = list(dict.fromkeys(newest))[:2 * GIT_TRUNK]
        wanted = set(heads).union(newest)
        unread = sorted(wanted - set(parents))
        if unread:
            commits(["--no-walk=unsorted"] + unread + ["--"])
        codes = {commit: code for commit, code in codes.items() if commit in wanted}
        codes.update(self._codes(common, sorted(wanted - set(codes)), parents, started))
        own = dict.fromkeys(heads)
        main = None
        if trunk:
            if heads:
                # Newest first; a head older than all of these is old work anyway.
                unmerged = self._run(common, ["rev-list", "-n", str(GIT_OWN)] + sorted(set(heads))
                                     + ["--not"] + trunk + ["--"]).split()
                own.update({head: times[head] for head in set(heads).intersection(unmerged)})
            main = list(dict.fromkeys(codes[commit] for commit in newest if commit in codes))[:GIT_TRUNK]
        # A builder's copy often holds its own branch and no trunk: the first
        # commit under that branch is the project's all the same.
        start = trunk[:1] or sorted(set(heads))
        if project is None and start and (
                self._run(common, ["rev-parse", "--is-shallow-repository"]).strip() == "false"):
            roots = self._run(common, ["rev-list", "--first-parent", "--max-parents=0"] + start + ["--"]).split()
            project = min(roots)[:12]
        whole = wanted <= set(codes) and self.clock() - started < GIT_BUDGET
        return {"project": project, "main": main, "codes": codes, "own": own, "newest": newest}, whole

    def _codes(self, common, commits, parents, started):
        """A change's own id survives a rebase; a merge or an empty change keeps its commit id.

        A change git was stopped on is left out, to be asked again.
        """
        codes = {commit: commit[:10] for commit in commits}
        plain = [commit for commit in commits if len(parents[commit]) < 2]
        batches = [plain[at:at + GIT_BATCH] for at in range(0, len(plain), GIT_BATCH)]
        while batches:
            batch = batches.pop()
            try:
                if self.clock() - started >= GIT_BUDGET:
                    raise GitStopped()
                # No context lines, so that a neighbouring change does not alter the id.
                answer = self._run(common, ["diff-tree", "--stdin", "-p", "-U0", "--root", "--full-index",
                                            "--no-ext-diff", "--no-textconv"], ["patch-id", "--stable"],
                                   feed="".join(commit + "\n" for commit in batch))
            except (GitStopped, ValueError) as exc:
                # One unreadable or enormous change must not hide the others.
                if len(batch) > 1 and self.clock() - started < GIT_BUDGET:
                    batches += [[commit] for commit in batch]
                elif isinstance(exc, GitStopped):
                    for commit in batch:
                        del codes[commit]
                continue
            for line in answer.splitlines():
                patch, commit = line.split(" ")
                codes[commit] = patch[:10]
        return codes


def _wt_record(root, admin, kind, missing=False, common=None, heads=None):
    name = os.path.basename(root)
    if root in HOMES or not _wt_name(name):
        raise ValueError("invalid folder name")
    text, mtime = _wt_read(os.path.join(admin, "HEAD"))
    branch, detached = None, None
    if text.startswith("ref: refs/heads/"):
        branch = text[16:]
        if (re.fullmatch(r"[A-Za-z0-9._/-]{1,120}", branch) is None
                or branch.startswith("/") or ".." in branch):
            raise ValueError("invalid branch")
    elif re.fullmatch(r"[A-Fa-f0-9]{40}", text):
        detached = text[:7].lower()
    else:
        raise ValueError("invalid HEAD")
    identity = hashlib.sha1(os.fsencode(root)).hexdigest()[:12]
    ref = "refs/heads/%s" % branch
    commit = text.lower() if branch is None else _wt_refs(common or admin, [ref]).get(ref)
    # A lane stopped in a rebase is detached at its own work: not a copy of it.
    rebasing = branch is None and any(os.path.lexists(os.path.join(admin, name))
                                      for name in ("rebase-merge", "rebase-apply"))
    if heads is not None:
        heads[identity] = None if rebasing else commit
    return {"id": identity, "name": _label(name, "git"),
            "kind": kind, "branch": branch, "detached": detached, "missing": missing,
            "head_mtime": mtime, "head": commit and commit[:7]}


def _wt_children(path):
    descriptor = _wt_dir(path)
    try:
        return sorted(os.listdir(descriptor))
    finally:
        os.close(descriptor)


WT_REPORT_BYTES = 60000
WT_REPORT_CODES = 400


def _wt_facts(data, commons, heads, facts):
    """Add BC3's fields: short codes and plain answers only."""
    budget = WT_REPORT_CODES
    for common, repo in commons.items():
        trees = repo["worktrees"]
        project, main, answers = facts.lookup(common, [heads.get(tree["id"]) for tree in trees], _wt_trunk(common))
        if main is not None and len(main) > budget:
            main = None
        budget -= len(main or ())
        repo.update(project=project, main_codes=main)
        for tree in trees:
            code, work = answers.get(heads.get(tree["id"]), (None, None))
            tree.update(code=code, work=work, active=facts.active(tree["id"]))
    # BC4's records share what is left of the code limit, after every repo's trunk codes.
    for common, repo in commons.items():
        trees, main = repo["worktrees"], repo["main_codes"]
        entered, bases = facts.extra(common, [heads.get(tree["id"]) for tree in trees if heads.get(tree["id"])])
        if entered is not None:
            entered = None if main is None else [list(item) for item in entered if item[0] in set(main)]
        if entered is not None and len(entered) > budget:
            entered = None
        budget -= len(entered or ())
        repo["entered"] = entered
        for tree in trees:
            tree["base"] = bases.get(heads.get(tree["id"]))
    size = lambda: len(json.dumps(data, separators=(",", ":")))
    # Too big: BC4's records go first, then the trunk codes, then all of it.
    for key in ("entered", "main_codes"):
        for repo in reversed(data["repos"]):
            if size() > WT_REPORT_BYTES:
                repo[key] = None
                repo["entered"] = None
    if size() > WT_REPORT_BYTES:
        for repo in data["repos"]:
            for item, keys in [(repo, ("project", "main_codes", "entered"))] + [
                    (tree, ("code", "work", "active", "base")) for tree in repo["worktrees"]]:
                for key in keys:
                    del item[key]


def _wt_root(path, levels=13):
    """The nearest folder holding .git, looking at most twelve parents up."""
    root = _wt_path(path, "/")
    for level in range(levels):
        try:
            os.lstat(os.path.join(root, ".git"))
            return root
        except FileNotFoundError:
            parent = os.path.dirname(root)
            if parent == root:
                break
            root = parent
    raise ValueError("no repo")


def discover_worktrees(cwds, home=None, facts=None, helpers=None):
    """Return ({repos: [...]}, {pid: id}); no path is returned or persisted.

    Check the starting directory and at most twelve ancestors. Optional roots
    enumerate direct standalone clones, never recursively. Invalid entries are
    skipped whole. A clone is its own repo: no remote/config identity is read.

    With facts (BC3) the report also carries git's answers, and repos agents
    worked in within the last day. A helper's folder can only mark a worktree
    active; it never brings one in.
    """
    candidates, clones = [], set()
    if home is not None:
        try:
            text, _ = _wt_read(os.path.join(str(home), "worktree-roots"), private=True)
            roots = text.splitlines()
            if len(roots) > 8 or any(not os.path.isabs(root) for root in roots):
                raise ValueError("invalid roots")
            for root in roots:
                try:
                    root = _wt_path(root, "/")
                    children = _wt_children(root)
                except (OSError, ValueError, UnicodeError):
                    continue
                for name in children:
                    path = os.path.join(root, name)
                    if not _wt_name(name):
                        continue
                    try:
                        descriptor = _wt_dir(os.path.join(path, ".git"))
                    except (OSError, ValueError):
                        continue
                    os.close(descriptor)
                    clones.add(path)
                    candidates.append((None, path, False))
        except (OSError, ValueError, UnicodeError):
            pass
    remembered = [(None, path, False) for path in (facts.remembered() if facts else ()) if path not in clones]
    candidates = [(pid, path, True) for pid, path in cwds.items()] + remembered + candidates
    repos, links, included, count, heads = {}, {}, set(), 0, {}
    for pid, path, walk in candidates:
        if not isinstance(path, str) or not os.path.isabs(path):
            continue
        try:
            root = _wt_root(path, 13 if walk else 1)
            known = hashlib.sha1(os.fsencode(root)).hexdigest()[:12]
            if known in included:
                if pid is not None:
                    links[pid] = known
                continue
            if len(repos) >= 40 or count >= 200:
                continue
            common, admin = _wt_metadata(root)
            current = _wt_record(root, admin, "linked" if admin != common else
                                 "clone" if root in clones else "main", common=common, heads=heads)
            if common not in repos:
                if len(repos) >= 40 or count >= 200:
                    continue
                main = os.path.dirname(common)
                first = _wt_record(main, common, "clone" if main in clones else "main", heads=heads)
                repo = {"repo": first["name"], "worktrees": [first],
                        "main_head": _wt_ref(common, 'main') or _wt_ref(common, 'master')}
                repos[common] = repo
                included.add(first["id"])
                count += 1
                try:
                    entries = _wt_children(os.path.join(common, "worktrees"))
                except (OSError, ValueError):
                    entries = []
                for entry in entries:
                    if count >= 200:
                        break
                    try:
                        if not _wt_name(entry):
                            continue
                        linked_admin = os.path.join(common, "worktrees", entry)
                        text, _ = _wt_read(os.path.join(linked_admin, "commondir"))
                        if _wt_path(text, linked_admin) != common:
                            continue
                        text, _ = _wt_read(os.path.join(linked_admin, "gitdir"))
                        marker = _wt_path(text, linked_admin)
                        if os.path.basename(marker) != ".git":
                            continue
                        linked_root = os.path.dirname(marker)
                        try:
                            descriptor = _wt_dir(linked_root)
                        except FileNotFoundError:
                            missing = True
                        else:
                            os.close(descriptor)
                            missing = False
                            if _wt_pointer(linked_root) != linked_admin:
                                continue
                        record = _wt_record(linked_root, linked_admin, "linked", missing, common=common,
                                            heads=heads)
                        if record["id"] not in included:
                            repo["worktrees"].append(record)
                            included.add(record["id"])
                            count += 1
                    except (OSError, ValueError, UnicodeError):
                        continue
            if pid is not None and current["id"] in included:
                links[pid] = current["id"]
                if facts:
                    facts.remember(os.path.dirname(common))
        except (OSError, ValueError, UnicodeError):
            continue
    data = {"repos": list(repos.values())}
    if facts:
        seen = set(links.values())
        for path in set((helpers or {}).values()):
            try:
                identity = hashlib.sha1(os.fsencode(_wt_root(path))).hexdigest()[:12]
            except (OSError, ValueError, UnicodeError):
                continue
            if identity in included:
                seen.add(identity)
        facts.touch(seen)
        facts.keep(repos)
        _wt_facts(data, repos, heads, facts)
    return data, links


# Activity: is a running agent working right now? Each tool is read its own way.
# - Claude: the state its session register reports (busy, idle, waiting).
# - agy: its own log, which it holds open. Working, it logs several lines a minute; idle, only a
#   heartbeat of 2 lines every 6 minutes. Busy means at least AGY_BUSY_LINES lines in the last
#   ACTIVE_WINDOW seconds. Only the timestamp at the start of each line is read, never the text.
# - Codex: the session log it holds open. Busy means it was written in the last ACTIVE_WINDOW
#   seconds (its modification time only). A Codex process holding no session log open reports no
#   activity here; the page treats a Codex lane's process as working (lanes run one turn at a time).
AGY_LOG = re.compile(r"/antigravity-cli/log/cli-[^/]+\.log$")
CODEX_LOG = re.compile(r"/\.codex/sessions/.+/rollout-[^/]+\.jsonl$")
GLOG = re.compile(rb"^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})", re.M)
ACTIVE_WINDOW = 180
AGY_BUSY_LINES = 5
BUSY_CPU = 5.0  # percent of one core across the agent's whole process tree; idle agents sit near 0
TAIL_BYTES = 65536
CLAUDE_STATES = {"busy": "busy", "waiting": "wait", "idle": "idle"}


def open_files(pids, darwin):
    """Paths each process holds open (names only; nothing is read here)."""
    out = {p: [] for p in pids}
    if not pids:
        return out
    if darwin:
        cur = None
        text = sh(["lsof", "-a", "-d", "0-999", "-p", ",".join(str(p) for p in pids), "-Fpn"], timeout=20, partial=True)
        for line in text.splitlines():
            if line.startswith("p"):
                cur = int(line[1:])
            elif line.startswith("n") and cur in out:
                out[cur].append(line[1:])
    else:
        for p in pids:
            try:
                names = os.listdir(f"/proc/{p}/fd")
            except OSError:
                continue
            for n in names:
                try:
                    out[p].append(os.readlink(f"/proc/{p}/fd/{n}"))
                except OSError:
                    pass
    return out


def glog_times(path, now):
    """Epoch times of the glog-style line stamps in the last TAIL_BYTES of a log (stamps only)."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - TAIL_BYTES))
            tail = f.read()
    except OSError:
        return []
    year = time.localtime(now).tm_year
    times = []
    for mo, dd, hh, mi, ss in GLOG.findall(tail):
        try:
            t = time.mktime((year, int(mo), int(dd), int(hh), int(mi), int(ss), 0, 0, -1))
        except (OverflowError, ValueError):
            continue
        if t > now + 86400:  # a stamp from last December, read in January
            t = time.mktime((year - 1, int(mo), int(dd), int(hh), int(mi), int(ss), 0, 0, -1))
        times.append(t)
    return times


def activity(tool, paths, state, now):
    """("busy" | "idle" | "wait" | None, seconds since its last activity or None)."""
    if tool == "claude":
        return CLAUDE_STATES.get(state), None
    if tool == "agy":
        logs = [p for p in paths if AGY_LOG.search(p)]
        if not logs:
            return None, None
        stamps = [t for p in set(logs) for t in glog_times(p, now)]
        if not stamps:
            return None, None
        recent = sum(1 for t in stamps if 0 <= now - t <= ACTIVE_WINDOW)
        return ("busy" if recent >= AGY_BUSY_LINES else "idle"), max(0, int(now - max(stamps)))
    if tool == "codex":
        logs = [p for p in paths if CODEX_LOG.search(p)]
        if not logs:
            return None, None
        try:
            age = min(now - os.stat(p).st_mtime for p in set(logs))
        except OSError:
            return None, None
        return ("busy" if age <= ACTIVE_WINDOW else "idle"), max(0, int(age))
    return None, None


def decide_activity(acts, tool, cpu):
    act = next((a for a in ("busy", "wait", "idle") if a in acts), None)
    # A long, quiet tool run (tests, a build) writes no log, but its process tree uses CPU.
    if act == "idle" and tool in ("agy", "codex") and cpu >= BUSY_CPU:
        return "busy", "inferred"
    return act, "observed" if act is not None else None


def tmux_panes():
    panes = {}
    for line in sh(["tmux", "list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"], partial=True).splitlines():
        name, _, pid = line.partition("\t")
        if pid.strip().isdigit():
            panes[int(pid)] = name.strip()
    return panes


# Keep identical to collector._private_string_safe's user-name rule (normalised,
# case-folded, whole-word); this probe also runs as standalone source.
def _user_name_free(value):
    def comparison(text):
        visible = "".join(char for char in text if unicodedata.category(char) != "Cf")
        text = unicodedata.normalize("NFKC", unicodedata.normalize("NFKC", visible).casefold())
        return text.replace("\u0131", "i").replace("i\u0307", "i")
    named = comparison(value)
    return not any(name and re.search(r"(?<!\w)" + re.escape(name) + r"(?!\w)", named)
                   for name in (comparison(name) for name in USER_NAMES))


# Keep identical to collector._label; this probe also runs as standalone source.
def _label(value, tool):
    return value if (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9 ._:-]{1,64}", value)
                     and _address_free(value) and _user_name_free(value)) else tool


def claude_register():
    reg = {}
    folder = os.path.join(HOME, ".claude", "sessions")
    try:
        names = os.listdir(folder)
    except OSError:
        return reg
    for fn in names:
        if not re.fullmatch(r"\d+\.json", fn):
            continue
        try:
            with open(os.path.join(folder, fn)) as f:
                d = json.load(f)
            name = _label(d.get("name"), "")
            state = _label(d.get("status"), "")
            reg[int(fn[:-5])] = {"name": name, "state": state}
        except (OSError, ValueError, AttributeError, TypeError):
            continue
    return reg


def short_folder(path):
    if not path or path == "/" or path.rstrip("/") in HOMES or not path.startswith("/"):
        return "home"
    return os.path.basename(path.rstrip("/")) or "home"


def processes(darwin, worktrees=None, helpers=None):
    """helpers, when given, is filled with the folders of processes agents started."""
    table = process_table(darwin)
    agents = [p for p, r in table.items() if r["tool"] in AGENT_TOOLS]
    cwds = cwd_names(agents, darwin)
    reg = claude_register()

    def ancestors(pid):
        seen = 0
        while pid in table and seen < 40:
            yield pid
            pid = table[pid]["ppid"]
            seen += 1

    def top_agent(pid):
        root = None
        for a in ancestors(pid):
            if table[a]["tool"] in AGENT_TOOLS:
                root = a
        return root

    if helpers is not None:
        started = [pid for pid, row in table.items()
                   if row["tool"] not in AGENT_TOOLS and top_agent(pid) is not None][:HELPERS]
        helpers.update(cwd_names(started, darwin) if started else {})
    links = worktrees(cwds) if worktrees is not None else discover_worktrees(cwds)[1]
    panes = tmux_panes()
    groups, group_of = {}, {}
    for pid in agents:
        root = top_agent(pid)
        if root in group_of:
            continue
        r = table[root]
        label, state = None, ""
        if root in reg and reg[root]["name"]:
            label, state = reg[root]["name"], reg[root]["state"]
        if label is None:
            for a in ancestors(root):
                if a in panes:
                    label = panes[a]
                    break
        if label is None:
            folder = short_folder(cwds.get(root) or cwds.get(pid))
            label = "app service" if folder == "home" else folder
        label = _label(label, r["tool"])
        key = (r["tool"], label)
        g = groups.setdefault(key, {"tool": r["tool"], "label": label[:80], "state": state,
                                    "n": 0, "up": 0, "cpu": 0.0, "rss": 0, "procs": 0, "roots": set()})
        group_of[root] = g
        g["roots"].add(root)
        g["n"] += 1
        g["up"] = max(g["up"], r["up"])
    # Every process counts once, toward the group of its topmost agent ancestor:
    # the agent, its helpers, and whatever it started (tests, tools, servers).
    for pid, me in table.items():
        root = top_agent(pid)
        g = group_of.get(root)
        if g is None:
            continue
        g["cpu"] += me["cpu"]
        g["rss"] += me["rss"]
        g["procs"] += 1
    # Activity, from each group's own agent processes (the topmost one and any agent it started).
    members = {}
    for pid in agents:
        g = group_of.get(top_agent(pid))
        if g is not None:
            members.setdefault(id(g), []).append(pid)
    files = open_files([p for p in agents if table[p]["tool"] in ("agy", "codex")], darwin)
    now = time.time()
    for g in groups.values():
        acts, quiet = [], []
        for pid in members.get(id(g), []):
            tool = table[pid]["tool"]
            state = reg.get(pid, {}).get("state", "") if tool == "claude" else ""
            act, q = activity(tool, files.get(pid, []), state, now)
            if act:
                acts.append(act)
            if q is not None:
                quiet.append(q)
        g["act"], g["act_basis"] = decide_activity(acts, g["tool"], g["cpu"])
        g["quiet"] = min(quiet) if quiet else None
    out = []
    for g in groups.values():
        g["pids"] = sorted(g.pop("roots"))
        identities = {links.get(pid) for pid in g["pids"]}
        g["wt"] = identities.pop() if len(identities) == 1 else None
        g["cpu"] = round(g["cpu"], 1)
        out.append(g)
    out.sort(key=lambda g: (g["tool"], g["label"]))
    return out


# Detailed system readings for the machine card's Details panel. All read-only and without root:
# per-core and total CPU use, CPU model, clock and temperature, GPU use, memory, temperature and
# power where the driver exposes them (Intel integrated graphics expose only their clock), memory
# breakdown, swap, disk, network rate and uptime. Anything unreadable is simply left out.
SAMPLED = {}
NET_SKIP = re.compile(r"^(lo|docker|veth|br-|virbr|tailscale|utun|tun|wg|awdl|llw|bridge|gif|stf|anpi|ap\d)")


_MACH_HOST = None


def _mach_host(lib):
    """Keep one host send right per process, shared by all Mach readers."""
    global _MACH_HOST
    pid = os.getpid()
    if _MACH_HOST is None or _MACH_HOST[0] != pid:
        import ctypes
        lib.mach_host_self.restype = ctypes.c_uint
        _MACH_HOST = (pid, lib.mach_host_self())
    return _MACH_HOST[1]


def core_ticks(darwin):
    """[(busy, total)] cumulative ticks per core."""
    if darwin:
        try:
            import ctypes
            lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
            lib.mach_host_self.restype = ctypes.c_uint
            lib.host_processor_info.argtypes = [ctypes.c_uint, ctypes.c_int, ctypes.POINTER(ctypes.c_uint),
                                                ctypes.POINTER(ctypes.POINTER(ctypes.c_uint)), ctypes.POINTER(ctypes.c_uint)]
            count, ninfo, info = ctypes.c_uint(), ctypes.c_uint(), ctypes.POINTER(ctypes.c_uint)()
            # PROCESSOR_CPU_LOAD_INFO = 2: per core, user / system / idle / nice ticks.
            if lib.host_processor_info(_mach_host(lib), 2, ctypes.byref(count), ctypes.byref(info), ctypes.byref(ninfo)) != 0:
                return []
            out = []
            for i in range(count.value):
                user, system, idle, nice = (info[i * 4 + k] for k in range(4))
                out.append((user + system + nice, user + system + idle + nice))
            try:
                lib.vm_deallocate.argtypes = [ctypes.c_uint, ctypes.c_size_t, ctypes.c_size_t]
                lib.vm_deallocate(ctypes.c_uint.in_dll(lib, "mach_task_self_").value,
                                  ctypes.cast(info, ctypes.c_void_p).value, ninfo.value * 4)
            except (ValueError, AttributeError):
                pass
            return out
        except (OSError, AttributeError, ImportError):
            return []
    out = []
    try:
        with open("/proc/stat", errors="replace") as f:
            for line in f:
                if line.startswith("cpu") and line[3:4].isdigit():
                    v = [_vint(x) for x in line.split()[1:9]]
                    if len(v) != 8 or any(x < 0 for x in v):
                        return []
                    out.append((sum(v) - v[3] - v[4], sum(v)))  # idle and iowait are not busy
    except (OSError, ValueError):
        return []
    return out


def net_bytes(darwin, timeout=15):
    """(received, sent) byte totals across physical interfaces, or None."""
    rx = tx = 0
    seen = False  # a reading with no interface row is a gap, not zero traffic
    if darwin:
        text = _vsh(["/usr/sbin/netstat", "-ibn"], timeout=timeout)
        if not text:
            return None
        for line in text.splitlines()[1:]:
            b = line.split()
            if len(b) >= 10 and "<Link#" in line:
                seen = True
                if not NET_SKIP.match(b[0]):
                    try:
                        a, b = _vint(b[-5]), _vint(b[-2])
                        if a < 0 or b < 0:
                            return None
                        rx, tx = rx + a, tx + b
                    except ValueError:
                        return None
        return (rx, tx) if seen else None
    try:
        with open("/proc/net/dev", errors="replace") as f:
            for line in f.readlines()[2:]:
                name, _, rest = line.partition(":")
                seen = True
                if NET_SKIP.match(name.strip()):
                    continue
                v = rest.split()
                a, b = _vint(v[0]), _vint(v[8])
                if a < 0 or b < 0:
                    return None
                rx, tx = rx + a, tx + b
    except (OSError, ValueError, IndexError):
        return None
    return (rx, tx) if seen else None


def read_text(path):
    try:
        with open(path, errors="replace") as f:
            return f.read().strip()
    except OSError:
        return None


def read_num(path, scale=1.0):
    try:
        value = read_text(path)
        if value is None or len(value) > 64:
            return None
        return float(value) / scale
    except (TypeError, ValueError, OverflowError):
        return None


def pci_name(dev):
    """Short marketing name of a PCI display device from lspci, e.g. "Iris Xe Graphics"."""
    slot = os.path.basename(os.path.realpath(dev))
    fields = re.findall(r'"([^"]*)"', sh(["lspci", "-mm", "-s", slot]))
    if len(fields) < 3:
        return None
    m = re.search(r"\[([^\]]+)\]", fields[2])
    return (m.group(1).split("/")[-1] if m else fields[2]).strip()[:60]


def gpus_linux():
    out = []
    for card in sorted(glob.glob("/sys/class/drm/card[0-9]")):
        dev = card + "/device"
        vendor = read_text(dev + "/vendor")
        if vendor == "0x1002":
            g = {"name": pci_name(dev) or "Radeon graphics", "pct": read_num(dev + "/gpu_busy_percent"),
                 "mem": read_num(dev + "/mem_info_vram_used"), "mem_total": read_num(dev + "/mem_info_vram_total"),
                 "gtt": read_num(dev + "/mem_info_gtt_used")}
            for hw in glob.glob(dev + "/hwmon/hwmon*"):
                g["temp"] = read_num(hw + "/temp1_input", 1000)
                g["watts"] = read_num(hw + "/power1_average", 1e6) or read_num(hw + "/power1_input", 1e6)
        elif vendor == "0x8086":
            mhz = read_num(card + "/gt_act_freq_mhz")
            if mhz is None:
                mhz = read_num(card + "/gt_cur_freq_mhz")
            mx = read_num(card + "/gt_max_freq_mhz")
            if mhz is None:  # the xe driver keeps its clocks per tile
                mhz = read_num(dev + "/tile0/gt0/freq0/act_freq")
                mx = read_num(dev + "/tile0/gt0/freq0/max_freq")
            g = {"name": pci_name(dev) or "Intel graphics", "mhz": mhz, "max_mhz": mx}
        else:
            continue  # NVIDIA is read through nvidia-smi below
        g = {k: v for k, v in g.items() if v is not None}
        if len(g) > 1:
            out.append(g)
    if shutil.which("nvidia-smi"):
        q = "name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw"
        for line in sh(["nvidia-smi", "--query-gpu=" + q, "--format=csv,noheader,nounits"], timeout=8).splitlines():
            v = [x.strip() for x in line.split(",")]
            if len(v) != 6:
                continue
            f = []
            for x in v[1:]:
                try:
                    f.append(float(x))
                except ValueError:
                    f.append(None)
            g = {"name": v[0][:60], "pct": f[0], "mem": None if f[1] is None else f[1] * 2 ** 20,
                 "mem_total": None if f[2] is None else f[2] * 2 ** 20, "temp": f[3], "watts": f[4]}
            out.append({k: x for k, x in g.items() if x is not None})
    return out


def gpus_darwin():
    text = sh(["ioreg", "-r", "-d", "1", "-c", "IOAccelerator"])
    pct = re.search(r'"Device Utilization %"=(\d+)', text)
    mem = re.search(r'"In use system memory"=(\d+)', text)
    if not pct:
        return []
    name = re.search(r'"model" = "([^"]+)"', text)
    g = {"name": (name.group(1) if name else "Apple GPU")[:60], "pct": float(pct.group(1))}
    if mem:
        g["mem"] = float(mem.group(1))
    return [g]


def cpu_temp_linux():
    for hw in glob.glob("/sys/class/hwmon/hwmon*"):
        name = read_text(hw + "/name")
        if name == "k10temp":
            return read_num(hw + "/temp1_input", 1000)  # Tctl
        if name == "coretemp":
            for lab in glob.glob(hw + "/temp*_label"):
                if read_text(lab) == "Package id 0":
                    return read_num(lab[:-6] + "_input", 1000)
    return None


def system_detail(darwin):
    d = {}
    t0, t1 = SAMPLED.get("ticks0") or [], SAMPLED.get("ticks1") or []
    if t0 and len(t0) == len(t1):
        per, busy, total = [], 0, 0
        for (b0, a0), (b1, a1) in zip(t0, t1):
            db, da = b1 - b0, a1 - a0
            busy, total = busy + db, total + da
            per.append(round(max(0.0, min(100.0, db * 100 / da)), 1) if da > 0 else 0.0)
        d["cores"] = per
        if total > 0:
            d["cpu_pct"] = round(busy * 100 / total, 1)
    n0, n1, span = SAMPLED.get("net0"), SAMPLED.get("net1"), SAMPLED.get("span")
    if n0 and n1 and span:
        d["net"] = [max(0, round((n1[0] - n0[0]) / span)), max(0, round((n1[1] - n0[1]) / span))]
    cpu = {}
    if darwin:
        cpu["model"] = sh(["sysctl", "-n", "machdep.cpu.brand_string"]).strip()[:60]
        for key, lvl in (("p", "0"), ("e", "1")):
            v = sh(["sysctl", "-n", "hw.perflevel" + lvl + ".physicalcpu"]).strip()
            if v.isdigit():
                cpu[key] = int(v)
        d["gpus"] = gpus_darwin()
        swap = re.findall(r"(total|used) = ([\d.]+)M", sh(["sysctl", "-n", "vm.swapusage"]))
        if swap:
            s = {k: float(v) * 2 ** 20 for k, v in swap}
            d["swap"] = [s.get("used", 0), s.get("total", 0)]
        vm = sh(["vm_stat"])
        page = re.search(r"page size of (\d+)", vm)
        if page:
            ps = int(page.group(1))
            pages = {k.strip(): int(v) for k, v in re.findall(r"^([^:\n]+):\s+(\d+)\.", vm, re.M)}
            d["mem"] = {k: pages[src] * ps for k, src in (("wired", "Pages wired down"),
                        ("compressed", "Pages occupied by compressor"), ("cached", "File-backed pages")) if src in pages}
        boot = re.search(r"sec = (\d+)", sh(["sysctl", "-n", "kern.boottime"]))
        if boot:
            d["uptime"] = int(time.time() - int(boot.group(1)))
        disk_root = "/System/Volumes/Data"
    else:
        info = read_text("/proc/cpuinfo") or ""
        m = re.search(r"^model name\s*:\s*(.+)$", info, re.M)
        if m:
            cpu["model"] = m.group(1).strip()[:60]
        mhz = [float(x) for x in re.findall(r"^cpu MHz\s*:\s*([\d.]+)", info, re.M)]
        if mhz:
            cpu["mhz"] = round(sum(mhz) / len(mhz))
        mx = read_num("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq", 1000)
        if mx:
            cpu["max_mhz"] = round(mx)
        t = cpu_temp_linux()
        if t is not None:
            cpu["temp"] = round(t, 1)
        d["gpus"] = gpus_linux()
        mi = {}
        for line in (read_text("/proc/meminfo") or "").splitlines():
            k, _, v = line.partition(":")
            if v.split():
                mi[k] = int(v.split()[0]) * 1024
        if mi:
            d["mem"] = {"cached": mi.get("Cached", 0) + mi.get("Buffers", 0), "avail": mi.get("MemAvailable", 0)}
            d["swap"] = [mi.get("SwapTotal", 0) - mi.get("SwapFree", 0), mi.get("SwapTotal", 0)]
        up = read_text("/proc/uptime")
        if up:
            d["uptime"] = int(float(up.split()[0]))
        disk_root = "/"
    if cpu:
        d["cpu"] = cpu
    try:
        du = shutil.disk_usage(disk_root)
        d["disk"] = [du.total - du.free, du.total]
    except OSError:
        pass
    return d


VITALS_CACHE = {}


_VITALS_DEADLINE = None


def _vpath(darwin, name):
    """Resolve once from trusted absolute paths, never ambient PATH."""
    state = VITALS_CACHE.setdefault(bool(darwin), {}).setdefault("paths", {})
    if name not in state:
        fixed = {"pmset": "/usr/bin/pmset", "route": "/sbin/route", "ping": "/sbin/ping"}
        if darwin:
            state[name] = fixed.get(name)
        else:
            candidates = {"nvidia-smi": ("/usr/bin/nvidia-smi",),
                          "ping": ("/usr/bin/ping", "/bin/ping", "/sbin/ping", "/usr/sbin/ping")}
            state[name] = next((path for path in candidates.get(name, ()) if shutil.which(path) == path), None)
    return state[name]


def _vsh(args, timeout=1):
    """All vitals subprocesses share one second of wall time per tick."""
    if not args[0]:
        return ""
    if _VITALS_DEADLINE is not None:
        timeout = min(timeout, _VITALS_DEADLINE - time.monotonic())
    if timeout <= 0:
        return ""
    return sh(args, timeout=timeout)


def _vint(value, base=10):
    """Bound every integer token before conversion (also on Python 3.9)."""
    if not isinstance(value, str) or len(value) > 64:
        raise ValueError("invalid numeric token")
    return int(value, base)


def _vnum(value, integer=False, maximum=None, signed=False):
    """An unreadable sensor stays unknown, including NaN and negative counters."""
    try:
        if type(value) is bool or (isinstance(value, (str, bytes)) and len(value) > 64):
            return None
        if integer and isinstance(value, str) and re.fullmatch(r"[+-]?[0-9]+", value.strip()):
            number = _vint(value)
        else:
            number = value if type(value) is int else float(value)
        if not math.isfinite(number) or (number < 0 and not signed) or (maximum is not None and number > maximum):
            return None
        if integer and type(number) is not int and not number.is_integer():
            return None
        return int(number) if integer else number + 0  # + 0 turns -0.0 into 0.0
    except (TypeError, ValueError, OverflowError):
        return None


def _vcached(state, key, now, seconds, reader):
    previous = state.get(key)
    if previous is None or now - previous[0] >= seconds:
        try:
            value = reader()
        except Exception:  # A failed attempt is cached just like a missing reading.
            value = None
        state[key] = (now, value)
    return state[key][1]


def _vrates(state, key, now, counters):
    previous = state.get(key)
    state[key] = (now, counters)
    if (counters is None or previous is None or previous[1] is None
            or now - previous[0] < 0.5 or any(a < b for a, b in zip(counters, previous[1]))):
        return None, None
    def rate(a, b):
        try:
            value = _vnum((a - b) / (now - previous[0]), maximum=2**60)
            return round(value) if value is not None else None
        except (TypeError, ValueError, OverflowError):
            return None
    return tuple(rate(a, b) for a, b in zip(counters, previous[1]))


def _sysctl_raw(name):
    """sysctlbyname avoids launching sysctl on the two-second path."""
    try:
        import ctypes
        lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
        lib.sysctlbyname.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
                                     ctypes.c_void_p, ctypes.c_size_t]
        size = ctypes.c_size_t()
        if lib.sysctlbyname(name.encode("ascii"), None, ctypes.byref(size), None, 0) != 0 or not 0 < size.value <= 1024:
            return None
        buf = ctypes.create_string_buffer(size.value)
        if lib.sysctlbyname(name.encode("ascii"), buf, ctypes.byref(size), None, 0) != 0:
            return None
        return buf.raw[:size.value]
    except (OSError, AttributeError, ImportError):
        return None


def _darwin_stats():
    try:
        import ctypes
        lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
        lib.mach_host_self.restype = ctypes.c_uint
        lib.host_statistics64.argtypes = [ctypes.c_uint, ctypes.c_int, ctypes.POINTER(ctypes.c_uint),
                                         ctypes.POINTER(ctypes.c_uint)]
        lib.host_page_size.argtypes = [ctypes.c_uint, ctypes.POINTER(ctypes.c_size_t)]
        info, count, page = (ctypes.c_uint * 38)(), ctypes.c_uint(38), ctypes.c_size_t()
        host = _mach_host(lib)
        # HOST_VM_INFO64 = 4; active, wired and compressor page counts.
        if (lib.host_statistics64(host, 4, info, ctypes.byref(count)) != 0 or count.value < 38
                or lib.host_page_size(host, ctypes.byref(page)) != 0 or not page.value):
            return None
        return info[1], info[3], info[32], page.value
    except (OSError, AttributeError, ImportError):
        return None


def _vlinux_memory():
    info = {}
    for line in (read_text("/proc/meminfo") or "").splitlines():
        key, _, value = line.partition(":")
        fields = value.split()
        if len(fields) == 2 and fields[1] == "kB":
            number = _vnum(fields[0], integer=True)
            if number is not None:
                info[key] = number * 1024
    def difference(total, free):
        # The byte ceiling first: two equal out-of-range values must not subtract to a plausible 0.
        if (total in info and free in info and info[total] <= 2**60 and info[free] <= 2**60
                and info[total] >= info[free]):
            return info[total] - info[free]
        return None
    pressure = {}
    for line in (read_text("/proc/pressure/memory") or "").splitlines():
        match = re.match(r"(some|full) avg10=([\d.]+)(?:\s|$)", line)
        if match:
            value = _vnum(match[2], maximum=100)
            if value is not None:
                pressure[match[1]] = value
    level = None
    if set(pressure) == {"some", "full"}:
        level = "critical" if pressure["full"] >= 10 else "warn" if pressure["some"] >= 10 else "normal"
    return {"total": info.get("MemTotal"), "used": difference("MemTotal", "MemAvailable"),
            "swap_total": info.get("SwapTotal"), "swap_used": difference("SwapTotal", "SwapFree"), "pressure": level}


def _vdarwin_memory():
    def uint(name, size=8, offset=0):
        raw = _sysctl_raw(name)
        return int.from_bytes(raw[offset:offset + size], sys.byteorder) if raw and len(raw) >= offset + size else None
    stats = _darwin_stats()
    total = uint("hw.memsize")
    used = (sum(stats[:3]) * stats[3]) if stats else None
    if used is not None and total is not None and used > total:
        used = None
    swap_total, swap_used = uint("vm.swapusage"), uint("vm.swapusage", offset=16)
    if swap_total is not None and swap_used is not None and swap_used > swap_total:
        swap_used = None
    mem = {"total": total, "used": used, "swap_total": swap_total,
           "swap_used": swap_used,
           "pressure": {1: "normal", 2: "warn", 4: "critical"}.get(uint("kern.memorystatus_vm_pressure_level", 4))}
    hz = uint("hw.cpufrequency")
    boot = uint("kern.boottime")
    uptime = _vnum(time.time() - boot) if boot is not None else None
    uptime = int(uptime) if uptime is not None else None
    return mem, (round(hz / 1e6) if hz is not None else None), uptime


def _vroot_counters(state):
    try:
        device = os.stat("/").st_dev
        if state.get("disk_device") != device:
            state.pop("disk", None)
            state["disk_device"] = device
        major, minor = os.major(device), os.minor(device)
        for line in (read_text("/proc/diskstats") or "").splitlines():
            fields = line.split()
            if len(fields) >= 10 and _vint(fields[0]) == major and _vint(fields[1]) == minor:
                read, write = _vint(fields[5]), _vint(fields[9])
                if read >= 0 and write >= 0:
                    return read * 512, write * 512
    except (OSError, ValueError):
        pass
    return None


def _vlinux_battery():
    for path in sorted(glob.glob("/sys/class/power_supply/*")):
        if read_text(path + "/type") != "Battery":
            continue
        pct = _vnum(read_text(path + "/capacity"), maximum=100)
        status = read_text(path + "/status")
        battery = {"pct": pct, "charging": status == "Charging" if status in ("Charging", "Discharging", "Full", "Not charging") else None}
        watts = None
        if status == "Discharging":
            watts = read_num(path + "/power_now", 1e6)
            if watts is None:
                current = _vnum(read_num(path + "/current_now", 1e6))
                voltage = _vnum(read_num(path + "/voltage_now", 1e6))
                if current is not None and voltage is not None:
                    watts = current * voltage
        watts = _vnum(watts)
        return battery, ({"w": watts, "source": "battery"} if watts is not None else None)
    return None, None


def _vdarwin_battery():
    text = _vsh([_vpath(True, "pmset"), "-g", "batt"], timeout=1)
    match = re.search(r"(?<![\w.+-])([0-9]{1,3})%;\s*(charging|discharging|charged|finishing charge);", text)
    if not match or len(match[1]) > 3 or _vint(match[1]) > 100:
        return None
    return {"pct": _vint(match[1]), "charging": match[2] in ("charging", "finishing charge")}


def _vnvidia():
    query = "utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw"
    lines = _vsh([_vpath(False, "nvidia-smi"), "--query-gpu=" + query, "--format=csv,noheader,nounits"], timeout=1).splitlines()
    fields = lines[0].split(",") if lines else []
    if len(fields) != 5:
        return {"kind": "nvidia"}, None, None
    util, used, total, temp, power = [_vnum(value, signed=(i == 3)) for i, value in enumerate(fields)]
    return ({"kind": "nvidia", "util_pct": _vnum(util, integer=True, maximum=100),
             "vram_used": _vnum(used * 2 ** 20, integer=True) if used is not None else None,
             "vram_total": _vnum(total * 2 ** 20, integer=True) if total is not None else None}, temp,
            {"w": power, "source": "gpu"} if power is not None else None)


def _vlinux_sensors(state, now):
    cpu, fans = None, []
    for hw in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        name = read_text(hw + "/name")
        if name == "k10temp":
            cpu = _vnum(read_num(hw + "/temp1_input", 1000), signed=True)
        elif name == "coretemp":
            for label in glob.glob(hw + "/temp*_label"):
                if read_text(label) == "Package id 0":
                    cpu = _vnum(read_num(label[:-6] + "_input", 1000), signed=True)
        for path in sorted(glob.glob(hw + "/fan*_input")):
            rpm = _vnum(read_text(path), integer=True)
            if rpm is not None and len(fans) < 8:
                fans.append(rpm)
    gpu, temp, power = {"kind": "none"}, None, None
    for card in sorted(glob.glob("/sys/class/drm/card[0-9]")):
        dev = card + "/device"
        if read_text(dev + "/vendor") != "0x1002":
            continue
        gpu = {"kind": "amd", "util_pct": _vnum(read_text(dev + "/gpu_busy_percent"), integer=True, maximum=100),
               "vram_used": _vnum(read_text(dev + "/mem_info_vram_used"), integer=True),
               "vram_total": _vnum(read_text(dev + "/mem_info_vram_total"), integer=True)}
        for hw in glob.glob(dev + "/hwmon/hwmon*"):
            temp = _vnum(read_num(hw + "/temp1_input", 1000), signed=True)
            watts = read_num(hw + "/power1_average", 1e6)
            if watts is None:
                watts = read_num(hw + "/power1_input", 1e6)
            watts = _vnum(watts)
            if watts is not None:
                power = {"w": watts, "source": "gpu"}
        break
    if _vpath(False, "nvidia-smi"):
        gpu, temp, power = _vcached(state, "nvidia", now, 10, _vnvidia) or ({"kind": "nvidia"}, None, None)
    return {"cpu_c": cpu, "gpu_c": temp, "fans_rpm": fans or None}, gpu, power


def _vgateway(darwin):
    """The transient address is never cached or returned, only the latency is."""
    gateway = None
    if darwin:
        text = _vsh([_vpath(True, "route"), "-n", "get", "default"], timeout=1)
        match = re.search(r"^[ \t]*gateway:[ \t]*(\S+)[ \t]*$", text, re.M)
        if match:
            gateway = match[1]
    else:
        for line in (read_text("/proc/net/route") or "").splitlines()[1:]:
            fields = line.split()
            try:
                if (len(fields) >= 4 and fields[1] == "00000000" and re.fullmatch(r"[0-9A-Fa-f]{1,8}", fields[3])
                        and _vint(fields[3], 16) & 3 == 3):
                    gateway = str(ipaddress.IPv4Address(_vint(fields[2], 16).to_bytes(4, "little")))
                    break
            except (ValueError, OverflowError):
                continue
    try:
        if type(gateway) is not str or "%" in gateway:
            return None
        address = ipaddress.IPv4Address(gateway)
        # RFC 1918 private IPv4 ranges, expressed as integer network addresses.
        nets = [ipaddress.IPv4Network(net) for net in ((0x0A000000, 8), (0xAC100000, 12), (0xC0A80000, 16))]
        lan = any(address in net and address not in (net.network_address, net.broadcast_address) for net in nets)
        if (not lan or not address.is_private or address.is_unspecified or address.is_multicast
                or address.is_loopback or address.is_link_local or int(address) == 0xffffffff):
            return None
    except ValueError:
        return None
    text = _vsh([_vpath(darwin, "ping"), "-c", "1", "-t" if darwin else "-W", "1", str(address)], timeout=1)
    match = re.search(r"time=([\d.]+)\s*ms", text)
    return _vnum(match[1]) if match else None


def _vbounded(result):
    """Inclusive emission bounds, mirrored by collector._vitals_data.

    Bytes/Bps <= 2**60, MHz <= 20,000, temperatures -50..150 C,
    fans <= 30,000 RPM, watts <= 5,000, latency <= 60,000 ms,
    uptime <= 100 Julian years, load <= 10,000; percentages 0..100.
    A bad numeric field is a gap, preserving its valid siblings.
    """
    limits = {
        "cpu": {"pct": (100, False), "mhz": (20000, True)},
        "mem": dict.fromkeys(("used", "total", "swap_used", "swap_total"), (2**60, True)),
        "disk": dict.fromkeys(("used", "total", "read_bps", "write_bps"), (2**60, True)),
        "net": dict.fromkeys(("rx_bps", "tx_bps"), (2**60, True)),
        "temp": {"cpu_c": (150, False), "gpu_c": (150, False)},
        "gpu": {"util_pct": (100, True), "vram_used": (2**60, True), "vram_total": (2**60, True)},
        "power": {"w": (5000, False)}, "battery": {"pct": (100, False)},
    }
    for group, fields in limits.items():
        part = result.get(group)
        if part is None:
            continue
        for key, (maximum, integer) in fields.items():
            if key not in part:
                continue
            value = _vnum(part[key], integer=integer, maximum=maximum, signed=(group == "temp"))
            part[key] = None if group == "temp" and value is not None and value < -50 else value
    for group, key, maximum, integer in (("cpu", "cores", 100, False), ("temp", "fans_rpm", 30000, True)):
        values = result[group].get(key)
        if values is not None:
            values = [_vnum(x, integer=integer, maximum=maximum) for x in values]
            if key == "fans_rpm":
                values = [x for x in values if x is not None]  # one bad fan is a gap, not the whole list
                result[group][key] = values or None
            else:
                result[group][key] = values if all(x is not None for x in values) else None
    result["gw_ms"] = _vnum(result.get("gw_ms"), maximum=60000)
    result["uptime_s"] = _vnum(result.get("uptime_s"), integer=True, maximum=3155760000)
    load = result.get("load")
    if load is not None:
        load = [_vnum(x, maximum=10000) for x in load]
        result["load"] = load if len(load) == 3 and all(x is not None for x in load) else None
    return result


def vitals(darwin):
    """Limit synchronous command work to one second, restoring on every exit."""
    global _VITALS_DEADLINE
    previous = _VITALS_DEADLINE
    _VITALS_DEADLINE = time.monotonic() + 1
    try:
        return _vitals(darwin)
    finally:
        _VITALS_DEADLINE = previous


def _vitals(darwin):
    """Cheap, address-free MV1 readings. First/reset deltas are honest gaps."""
    now = time.monotonic()
    state = VITALS_CACHE.setdefault(bool(darwin), {})
    try:
        ticks = core_ticks(darwin)[:256]
    except (OSError, ValueError, IndexError):
        ticks = []
    previous = state.get("ticks")
    state["ticks"] = ticks
    per, pct = None, None
    if ticks and previous and len(ticks) == len(previous):
        deltas = [(b - b0, a - a0) for (b, a), (b0, a0) in zip(ticks, previous)]
        if all(0 <= b <= a and a > 0 for b, a in deltas):
            per = [round(b * 100 / a, 1) for b, a in deltas]
            pct = round(sum(b for b, a in deltas) * 100 / sum(a for b, a in deltas), 1)
    result = {"v": 1, "cpu": {"pct": pct, "cores": per, "mhz": None}}
    if darwin:
        result["mem"], result["cpu"]["mhz"], result["uptime_s"] = _vdarwin_memory()
        result["battery"] = _vcached(state, "battery", now, 30, _vdarwin_battery)
        result["power"] = None
        result["temp"] = {"cpu_c": None, "gpu_c": None, "fans_rpm": None}
        result["gpu"] = {"kind": "none"}
        net = _vcached(state, "net_bytes", now, 10, lambda: net_bytes(True, timeout=1))
        # Rates for a cached cumulative reading use its measurement time.
        net_at = state["net_bytes"][0]
        if state.get("net_rate_at") != net_at:
            state["net_rates"] = _vrates(state, "net", net_at, net)
            state["net_rate_at"] = net_at
        rx, tx = state["net_rates"]
    else:
        result["mem"] = _vlinux_memory()
        mhz = [_vnum(x, maximum=20000) for x in re.findall(r"^cpu MHz\s*:\s*(\S+)", read_text("/proc/cpuinfo") or "", re.M)]
        mhz = [x for x in mhz if x is not None]
        result["cpu"]["mhz"] = round(sum(x / len(mhz) for x in mhz)) if mhz else None
        uptime = (read_text("/proc/uptime") or "").split()
        seconds = _vnum(uptime[0]) if uptime else None
        result["uptime_s"] = int(seconds) if seconds is not None else None
        result["battery"], battery_power = _vlinux_battery()
        result["temp"], result["gpu"], gpu_power = _vlinux_sensors(state, now)
        result["power"] = gpu_power if gpu_power is not None else battery_power
        rx, tx = _vrates(state, "net", now, net_bytes(False))
    result["net"] = {"rx_bps": rx, "tx_bps": tx}
    result["disk"] = {"used": None, "total": None, "read_bps": None, "write_bps": None}
    try:
        disk = shutil.disk_usage("/")
        total = _vnum(disk.total, integer=True, maximum=2**60)
        free = _vnum(disk.free, integer=True, maximum=2**60)
        used = total - free if total is not None and free is not None and free <= total else None
        result["disk"].update(used=used, total=total)
    except (OSError, TypeError, ValueError, OverflowError):
        pass
    if not darwin:
        read, write = _vrates(state, "disk", now, _vroot_counters(state))
        result["disk"].update(read_bps=read, write_bps=write)
    try:
        result["load"] = list(os.getloadavg())
    except (OSError, TypeError, ValueError, OverflowError):
        result["load"] = None
    # Resolving and pinging together every 60 s avoids retaining the address.
    result["gw_ms"] = _vcached(state, "gateway_ms", now, 60, lambda: _vgateway(darwin))
    return _vbounded(result)


def main():
    darwin = platform.system() == "Darwin"
    result = {"ok": False}
    try:
        result = metrics_darwin() if darwin else metrics_linux()
    except (OSError, ValueError, KeyError):
        result = {"ok": False}
    try:
        result["procs"] = processes(darwin)
    except Exception:  # never let the process list break the metrics
        result["procs"] = None
    try:
        result["sys"] = system_detail(darwin)
    except Exception:  # never let the detail readings break the metrics
        pass
    print(json.dumps(result))


if __name__ == "__main__":
    main()
