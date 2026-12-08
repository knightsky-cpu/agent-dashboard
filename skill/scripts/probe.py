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
import os
import platform
import re
import shutil
import subprocess
import stat
import time

AGENT_TOOLS = {"claude", "codex", "agy"}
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


def sh(cmd, timeout=15, partial=False):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return out.stdout if (out.returncode == 0 or partial) else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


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


# Worktree discovery reads only Git's location files and HEAD, never Git commands.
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


def _wt_read(path, private=False):
    directory = _wt_dir(os.path.dirname(path))
    try:
        descriptor = os.open(os.path.basename(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                             dir_fd=directory)
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
                raise ValueError("invalid metadata file")
            if private and (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600):
                raise ValueError("invalid roots permissions")
            content = os.read(descriptor, 4096)
            if os.fstat(descriptor).st_size > 4096:
                raise ValueError("metadata grew")
            text = content.decode("utf-8")
            return (text[:-1] if text.endswith("\n") else text), info.st_mtime
        finally:
            os.close(descriptor)
    finally:
        os.close(directory)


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


def _wt_record(root, admin, kind, missing=False):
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
    return {"id": hashlib.sha1(os.fsencode(root)).hexdigest()[:12], "name": _label(name, "git"),
            "kind": kind, "branch": branch, "detached": detached, "missing": missing,
            "head_mtime": mtime}


def _wt_children(path):
    descriptor = _wt_dir(path)
    try:
        return sorted(os.listdir(descriptor))
    finally:
        os.close(descriptor)


def discover_worktrees(cwds, home=None):
    """Return ({repos: [...]}, {pid: id}); no path is returned or persisted.

    Check the starting directory and at most twelve ancestors. Optional roots
    enumerate direct standalone clones, never recursively. Invalid entries are
    skipped whole. A clone is its own repo: no remote/config identity is read.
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
    candidates = [(pid, path, True) for pid, path in cwds.items()] + candidates
    repos, links, included, count = {}, {}, set(), 0
    for pid, path, walk in candidates:
        if not isinstance(path, str) or not os.path.isabs(path):
            continue
        try:
            root = _wt_path(path, "/")
            for level in range(13 if walk else 1):
                try:
                    os.lstat(os.path.join(root, ".git"))
                    break
                except FileNotFoundError:
                    parent = os.path.dirname(root)
                    if parent == root:
                        raise ValueError("no repo")
                    root = parent
            else:
                continue
            known = hashlib.sha1(os.fsencode(root)).hexdigest()[:12]
            if known in included:
                if pid is not None:
                    links[pid] = known
                continue
            if len(repos) >= 40 or count >= 200:
                continue
            common, admin = _wt_metadata(root)
            current = _wt_record(root, admin, "linked" if admin != common else
                                 "clone" if root in clones else "main")
            if common not in repos:
                if len(repos) >= 40 or count >= 200:
                    continue
                main = os.path.dirname(common)
                first = _wt_record(main, common, "clone" if main in clones else "main")
                repo = {"repo": first["name"], "worktrees": [first]}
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
                        record = _wt_record(linked_root, linked_admin, "linked", missing)
                        if record["id"] not in included:
                            repo["worktrees"].append(record)
                            included.add(record["id"])
                            count += 1
                    except (OSError, ValueError, UnicodeError):
                        continue
            if pid is not None and current["id"] in included:
                links[pid] = current["id"]
        except (OSError, ValueError, UnicodeError):
            continue
    return {"repos": list(repos.values())}, links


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


# Keep identical to collector._label; this probe also runs as standalone source.
def _label(value, tool):
    return value if (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9 ._:-]{1,64}", value)
                     and _address_free(value) and value.strip() not in USER_NAMES) else tool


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


def processes(darwin, worktrees=None):
    table = process_table(darwin)
    agents = [p for p, r in table.items() if r["tool"] in AGENT_TOOLS]
    cwds = cwd_names(agents, darwin)
    links = worktrees(cwds) if worktrees is not None else discover_worktrees(cwds)[1]
    panes = tmux_panes()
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
            if lib.host_processor_info(lib.mach_host_self(), 2, ctypes.byref(count), ctypes.byref(info), ctypes.byref(ninfo)) != 0:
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
        with open("/proc/stat") as f:
            for line in f:
                if line.startswith("cpu") and line[3:4].isdigit():
                    v = [int(x) for x in line.split()[1:9]]
                    out.append((sum(v) - v[3] - v[4], sum(v)))  # idle and iowait are not busy
    except (OSError, ValueError):
        return []
    return out


def net_bytes(darwin):
    """(received, sent) byte totals across physical interfaces, or None."""
    rx = tx = 0
    if darwin:
        text = sh(["netstat", "-ibn"])
        if not text:
            return None
        for line in text.splitlines()[1:]:
            b = line.split()
            if len(b) >= 10 and "<Link#" in line and not NET_SKIP.match(b[0]):
                try:
                    rx, tx = rx + int(b[-5]), tx + int(b[-2])
                except ValueError:
                    pass
        return rx, tx
    try:
        with open("/proc/net/dev") as f:
            for line in f.readlines()[2:]:
                name, _, rest = line.partition(":")
                if NET_SKIP.match(name.strip()):
                    continue
                v = rest.split()
                rx, tx = rx + int(v[0]), tx + int(v[8])
    except (OSError, ValueError, IndexError):
        return None
    return rx, tx


def read_text(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def read_num(path, scale=1.0):
    try:
        return float(read_text(path)) / scale
    except (TypeError, ValueError):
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
