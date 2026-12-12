#!/usr/bin/env python3
"""Read-only snapshot of every machine on a dashboard -> metrics.json.

Usage: python3 -I snapshot.py DASHBOARD_DIR

Reads DASHBOARD_DIR/dashboard.json. Each machine has "id" and "host":
"local" for this computer, an ssh alias the person already uses, or "none"
to skip it. Runs probe.py on each machine in parallel (locally, or with its
source piped to "python3 -I -" over ssh in batch mode) and writes
DASHBOARD_DIR/metrics.json: CPU load, memory and the agent CLI processes.
Read-only everywhere.
"""
import copy
import json
import math
import os
import re
import selectors
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

PROBE = Path(__file__).resolve().parent / "probe.py"

PROBE_INTERVAL = 15.0
PROBE_MAX_BYTES = 4 * 1024 * 1024  # a reading is a few KB; more than this is refused
_PROBE_CACHE = {}
_PROBE_LOCK = threading.Lock()


class _ProbeReading:
    """One fallback target; its lock shares in-flight reads without serializing hosts."""
    def __init__(self):
        self.lock = threading.Lock()
        self.at = None
        self.result = None

    def read(self, host, folder):
        with self.lock:
            if self.at is None or time.monotonic() - self.at >= PROBE_INTERVAL:
                self.result = probe(host, folder)
                # Include slow or unsuccessful probes in the throttle.
                self.at = time.monotonic()
            return copy.deepcopy(self.result)


def ssh_cmd(host, folder):
    # Reuse one ssh connection per host between probes (a socket must be a short path).
    ctl = Path.home() / "agent-dashboard" / ".s"
    ctl.mkdir(mode=0o700, parents=True, exist_ok=True)
    # %C is a fixed 40 characters; ssh first binds "<path>.<16 random>", and the limit is 104 bytes.
    reuse = ["-o", "ControlMaster=auto", "-o", f"ControlPath={ctl}/%C", "-o", "ControlPersist=120"]
    if len(str(ctl)) > 44:
        reuse = []
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", *reuse, "--", host, "python3", "-I", "-"]


def probe(host, folder, timeout=40):
    if host == "none" or (host or "").startswith("-"):
        return {"ok": False}
    source = PROBE.read_text()
    if host in (None, "", "local"):
        cmd, stdin = [sys.executable, "-I", str(PROBE)], None
    else:
        cmd, stdin = ssh_cmd(host, folder), source
    try:
        out = _run_bounded(cmd, stdin, timeout, PROBE_MAX_BYTES)
        if out is None:
            return {"ok": False}
        return sane(json.loads(out.decode("utf-8", "replace").strip().splitlines()[-1]))
    except (subprocess.TimeoutExpired, OSError, ValueError, IndexError):
        return {"ok": False}


def _run_bounded(cmd, stdin, timeout, max_bytes):
    """Output of a command that exits 0, or None; at most max_bytes are read, then it is killed."""
    deadline = time.monotonic() + timeout
    process = subprocess.Popen(cmd, stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        if stdin is not None:
            # A writer thread, so a command that never reads cannot hold this past the timeout.
            def feed():
                try:
                    process.stdin.write(stdin.encode())
                except (OSError, ValueError):
                    pass
                finally:
                    try:
                        process.stdin.close()
                    except OSError:
                        pass
            threading.Thread(target=feed, daemon=True).start()
        output = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise subprocess.TimeoutExpired(cmd, timeout)
                chunk = os.read(process.stdout.fileno(), min(65536, max_bytes + 1 - len(output)))
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > max_bytes:
                    return None
        if process.wait(timeout=max(0.1, deadline - time.monotonic())) != 0:
            return None
        return bytes(output)
    finally:
        try:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
        finally:
            process.stdout.close()


PROC_FIELDS = ("tool", "label", "state", "n", "up", "cpu", "rss", "procs", "act", "act_basis", "quiet", "pids", "wt")


def clean_procs(groups):
    """Validate untrusted process groups; only the fields the probe emits survive."""
    if not isinstance(groups, list):
        return None

    def number(value):
        try:
            return type(value) in (int, float) and math.isfinite(value) and value >= 0
        except OverflowError:
            return False

    def valid(group):
        if not isinstance(group, dict) or group.get("tool") not in ("claude", "codex", "agy"):
            return False
        for key in ("label", "state"):
            if key in group and (not isinstance(group[key], str) or len(group[key]) > 200):
                return False
        for key in ("n", "procs", "up", "rss"):
            if key in group and (type(group[key]) is not int or not 0 <= group[key] <= 2 ** 53 - 1):
                return False
        if "pids" in group and (not isinstance(group["pids"], list) or
                any(type(pid) is not int or not 1 <= pid <= 2147483647 for pid in group["pids"])):
            return False
        for key in ("cpu", "quiet"):
            if key in group and not (key == "quiet" and group[key] is None) and not number(group[key]):
                return False
        if group.get("act") not in (None, "busy", "wait", "idle"):
            return False
        if group.get("act_basis") not in (None, "observed", "inferred"):
            return False
        wt = group.get("wt")
        return wt is None or (isinstance(wt, str) and re.fullmatch(r"[0-9a-f]{12}", wt) is not None)

    return [{key: group[key] for key in PROC_FIELDS if key in group} for group in groups if valid(group)]


def sane(r):
    """Keep only well-formed readings, so a bad probe cannot break the page."""
    if not isinstance(r, dict) or not r.get("ok"):
        return {"ok": False, "procs": clean_procs(r.get("procs")) if isinstance(r, dict) else None}
    try:
        load = [float(x) for x in r["load"]][:3]
        assert len(load) == 3 and int(r["cores"]) > 0 and int(r["mem_total"]) > 0
    except (KeyError, TypeError, ValueError, AssertionError):
        return {"ok": False, "procs": None}
    r["load"] = load
    r["procs"] = clean_procs(r.get("procs"))
    return r


def collect(folder, hub=None):
    folder = Path(folder).resolve()
    data = json.loads((folder / "dashboard.json").read_text())
    machines = data["machines"]
    selected, store_snapshot = hub() if hub is not None else ({}, {"hosts": {}})
    targets = [(folder, m["id"], m.get("host", "local")) for m in machines]
    with _PROBE_LOCK:
        active = set(targets)
        for key in list(_PROBE_CACHE):
            if key[0] == folder and key not in active:
                del _PROBE_CACHE[key]
        probes = [_PROBE_CACHE.setdefault(key, _ProbeReading()) for key in targets]

    def reading(pair):
        machine, cached = pair
        collector = machine.get("collector")
        if hub is not None and isinstance(collector, dict) and collector.get("enabled") is True:
            host_id = collector.get("host_id", machine["id"])
            host = store_snapshot["hosts"].get(host_id) if isinstance(host_id, str) else None
            if (host is not None and selected.get(machine["id"]) == host_id and not host["stale"]
                    and host["sample_fresh"] and host["latest_sample"] is not None):
                return sane(copy.deepcopy(host["latest_sample"]))
        return cached.read(machine.get("host", "local"), folder)

    with ThreadPoolExecutor(max_workers=max(1, len(machines))) as pool:
        results = list(pool.map(reading, zip(machines, probes)))
    metrics = {m["id"]: r for m, r in zip(machines, results)}
    metrics["taken"] = datetime.now().astimezone().isoformat(timespec="seconds")
    return data, metrics


def main():
    if len(sys.argv) != 2:
        print("usage: snapshot.py DASHBOARD_DIR")
        return 2
    folder = Path(sys.argv[1]).resolve()
    data, metrics = collect(folder)
    tmp = folder / ".metrics.json.tmp"
    tmp.write_text(json.dumps(metrics, indent=2) + "\n")
    os.replace(tmp, folder / "metrics.json")
    bad = [m["id"] for m in data["machines"] if not metrics[m["id"]].get("ok")]
    print("snapshot", metrics["taken"], "unreachable:", ",".join(bad) or "none")
    return 0


if __name__ == "__main__":
    sys.exit(main())
