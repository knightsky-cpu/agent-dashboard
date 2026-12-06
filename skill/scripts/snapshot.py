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
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

PROBE = Path(__file__).resolve().parent / "probe.py"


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
        out = subprocess.run(cmd, input=stdin, capture_output=True, text=True, timeout=timeout)
        if out.returncode != 0:
            return {"ok": False}
        return sane(json.loads(out.stdout.strip().splitlines()[-1]))
    except (subprocess.TimeoutExpired, OSError, ValueError, IndexError):
        return {"ok": False}


def sane(r):
    """Keep only well-formed readings, so a bad probe cannot break the page."""
    if not isinstance(r, dict) or not r.get("ok"):
        return {"ok": False, "procs": r.get("procs") if isinstance(r, dict) and isinstance(r.get("procs"), list) else None}
    try:
        load = [float(x) for x in r["load"]][:3]
        assert len(load) == 3 and int(r["cores"]) > 0 and int(r["mem_total"]) > 0
    except (KeyError, TypeError, ValueError, AssertionError):
        return {"ok": False, "procs": None}
    r["load"] = load
    if not isinstance(r.get("procs"), list):
        r["procs"] = None
    return r


def collect(folder, hub=None):
    folder = Path(folder).resolve()
    data = json.loads((folder / "dashboard.json").read_text())
    machines = data["machines"]
    selected, store_snapshot = hub() if hub is not None else ({}, {"hosts": {}})

    def reading(machine):
        collector = machine.get("collector")
        if hub is not None and isinstance(collector, dict) and collector.get("enabled") is True:
            host_id = collector.get("host_id", machine["id"])
            host = store_snapshot["hosts"].get(host_id) if isinstance(host_id, str) else None
            if (host is not None and selected.get(machine["id"]) == host_id and not host["stale"]
                    and host["sample_fresh"] and host["latest_sample"] is not None):
                return sane(copy.deepcopy(host["latest_sample"]))
        return probe(machine.get("host", "local"), folder)

    with ThreadPoolExecutor(max_workers=max(1, len(machines))) as pool:
        results = list(pool.map(reading, machines))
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
