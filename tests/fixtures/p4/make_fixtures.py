"""Regenerate the synthetic P4 fixtures in this folder. Deterministic; every value is invented.

Usage: python3 -I tests/fixtures/p4/make_fixtures.py
"""
import copy
import json
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
B = datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc).timestamp()  # base wall clock for every event
GiB = 2 ** 30
MiB = 2 ** 20


def proc(tool, label, act, basis, cpu, pids, state="", up=3600, quiet=None, n=1):
    return {"tool": tool, "label": label, "state": state, "n": n, "up": up, "cpu": cpu, "rss": 300 * MiB + pids[0] % 97 * MiB,
            "procs": 2 * n + 1, "act": act, "act_basis": basis, "quiet": quiet, "pids": pids}


def metric(darwin, cores, mem_gb, pct, load, cpu_pct, procs):
    total = mem_gb * GiB
    return {"ok": True, "cores": cores, "load": load, "mem_total": total, "mem_used": round(total * pct / 100),
            "mem_used_pct": pct, "mem_note": "from memory status level" if darwin else "total minus available",
            "procs": procs,
            "sys": {"cores": [round(cpu_pct + (i * 7 % 11) - 5, 1) for i in range(cores)], "cpu_pct": cpu_pct,
                    "net": [120000 + cores * 1000, 40000 + cores * 500],
                    "cpu": {"model": "Example CPU %d-core" % cores, "p": cores // 2, "e": cores // 2} if darwin
                    else {"model": "Example CPU %d-thread" % cores, "mhz": 2400, "max_mhz": 4800, "temp": 52.0},
                    "gpus": [{"name": "Example GPU", "pct": 9.0, "mem": 512 * MiB, "mem_total": 8 * GiB}],
                    "mem": {"cached": 3 * GiB, "avail": 6 * GiB} if not darwin else {"wired": 2 * GiB, "compressed": GiB, "cached": 3 * GiB},
                    "swap": [0, 2 * GiB], "disk": [200 * GiB, 1000 * GiB], "uptime": 86400 * 3 + 3600}}


# Samples carry pids (the /snapshot and host.sample shape); /live.json procs do not.
SAMPLES = {
    "alpha": metric(True, 10, 32, 48, [2.1, 1.8, 1.5], 21.5, [
        proc("claude", "coordinator", "busy", "observed", 6.2, [4101], state="busy"),
        proc("claude", "merger", "idle", "observed", 0.3, [4103], state="idle"),
        proc("claude", "planning", "busy", "observed", 4.8, [4102], state="busy")]),
    "bravo": metric(False, 16, 64, 37, [3.4, 3.0, 2.6], 26.0, [
        proc("claude", "builder-1", "busy", "observed", 18.4, [5201], state="busy"),
        proc("claude", "builder-2", "idle", "observed", 0.2, [5202], state="idle"),
        proc("claude", "reviewer-1", "wait", "observed", 0.1, [5203], state="waiting"),
        proc("claude", "scratch-lane", "idle", "observed", 0.0, [5299], state="idle", up=900)]),
    "charlie": metric(False, 12, 32, 55, [4.2, 3.9, 3.1], 41.0, [
        proc("codex", "lane-1", "busy", "observed", 12.5, [6301], quiet=12),
        proc("codex", "lane-2", "busy", "inferred", 22.0, [6302, 6305], quiet=400, n=2)]),
    "delta": metric(True, 8, 16, 29, [0.9, 0.8, 0.7], 9.5, [
        proc("agy", "agy-reviewer", "idle", "observed", 0.4, [7401], quiet=600)]),
}
ECHO_OLD = metric(False, 8, 16, 33, [1.0, 1.1, 1.2], 14.0, [
    proc("claude", "builder-3", "busy", "observed", 9.0, [8501], state="busy"),
    proc("codex", "lane-4", "busy", "observed", 7.0, [8502], quiet=30)])

MACHINES = [
    ("alpha", "Alpha", "macOS", "hub and coordination", "#00e5ff", [
        ("Coordinator", "coord", "busy", "Lanes and reviews", "Plans the day and hands out passes.", None),
        ("Planning", "plan", "busy", "Next pass briefs", "Writes the briefs for lane-1 to lane-4.", None),
        ("Merger", "merge", "idle", "Merge train", "Fast-forwards reviewed passes.", None),
        ("Owner", "human", "idle", "Final approval", "Approves merges and pushes.", False)]),
    ("bravo", "Bravo", "Linux", "builders", "#ff2bd6", [
        ("builder-1", "build", "busy", "Pass A1 settings", "Builds pass A1.", None),
        ("builder-2", "build", "idle", "Pass A2 import", "Waiting for its next brief.", None),
        ("reviewer-1", "verify", "wait", "Verdicts for A1", "Reviews builder-1.", None)]),
    ("charlie", "Charlie", "Linux", "codex lanes", "#a6ff00", [
        ("lane-1", "codex", "busy", "Pass C1 cache", "Codex lane on pass C1.", None),
        ("lane-2", "codex", "review", "Pass C2 search", "Codex lane, pass C2 in review.", None),
        ("lane-3", "codex", "idle", "Pass C3 queued", "Codex lane with nothing running.", None)]),
    ("delta", "Delta", "macOS", "first-pass review", "#9d7bff", [
        ("agy-reviewer", "agy", "idle", "First passes", "agy first-pass reviewer.", None),
        ("reviewer-2", "verify", "idle", "Verdicts for C1", "Reviews lane-1.", None)]),
    ("echo", "Echo", "Linux", "spare builder", "#ff5a6e", [
        ("builder-3", "build", "busy", "Pass E1 packaging", "Builds pass E1.", None),
        ("lane-4", "codex", "busy", "Pass E2 installer", "Codex lane on pass E2.", None)]),
]

# host_id -> machine_id (P1 §7 /snapshot). bravo's collector sets host_id "bravo-1"; foxtrot maps to no enabled machine.
HOSTS = {"alpha": "alpha", "bravo-1": "bravo", "charlie": "charlie", "delta": "delta", "echo": "echo", "foxtrot": None}
EPOCH = {h: h[0] * 28 + "%04d" % (i + 1) for i, h in enumerate(HOSTS)}
BRAVO_NEW = "b" * 28 + "0012"
BOOT = {h: "00000000-0000-4000-8000-0000000000%02d" % (i + 1) for i, h in enumerate(HOSTS)}
CODEX_SID = "cccccccc-0000-4000-8000-000000000001"
STORE_ID = "5eed0000c0ffee42"  # /snapshot and SSE reset store identity: 16 hex characters
INGEST_LAG = 1.25  # ts_ingest = ts + INGEST_LAG for collector events; hub events have ts == ts_ingest


def no_pids(m):
    m = copy.deepcopy(m)
    for p in m["procs"]:
        p.pop("pids")
    return m


def live_body(machines):
    return {"updated": "2026-12-06T10:03:00+00:00", "metrics": metrics(machines), "machines": machines,
            "network": {"name": "Lab switch", "sub": "synthetic fixture", "phrase": "the lab network"},
            "source": "Synthetic fixture records."}


def metrics(machines):
    out = {"taken": "2026-12-06T10:03:00+00:00"}
    for m in machines:
        out[m["id"]] = no_pids(SAMPLES[m["id"]]) if m["id"] in SAMPLES else {"ok": False, "procs": None}
    return out


def machine_list():
    out = []
    for mid, name, os_, role, color, agents in MACHINES:
        recs = []
        for n, kind, status, title, desc, match in agents:
            a = {"name": n, "kind": kind, "status": status, "title": title, "desc": desc}
            if match is not None:
                a["match"] = match
            recs.append(a)
        out.append({"id": mid, "name": name, "os": os_, "role": role, "color": color, "host": "example-host", "agents": recs})
    return out


def claude(sid, pid, name, status, kind="interactive"):
    return {"harness": "claude", "session_id": "aaaaaaaa-0000-4000-8000-%012d" % sid, "pid": pid,
            "proc_start": str(int(B - 3600)), "kind": kind, "entrypoint": "cli", "version": "9.9.9", "name": name, "status": status}


def codex(**kw):
    return dict({"harness": "codex", "session_id": CODEX_SID}, **kw)


LIMITS_1 = {"primary": {"used_percent": 31.5, "window_minutes": 300, "resets_at": int(B + 7200)},
            "secondary": {"used_percent": 8.0, "window_minutes": 10080, "resets_at": int(B + 259200)}}
LIMITS_3 = {"primary": {"used_percent": 52.5, "window_minutes": 300, "resets_at": int(B + 7200)},
            "secondary": {"used_percent": 9.5, "window_minutes": 10080, "resets_at": int(B + 259200)}}


def usage(total, inp, out, last, limits=None):
    """token.usage data: input_tokens is the session's cumulative total, last_input_tokens the newest turn's."""
    d = codex(total_tokens=total, input_tokens=inp, output_tokens=out, context_window=200000, last_input_tokens=last)
    if limits is not None:
        d["rate_limits"] = limits
    return d


# (host_id, host_seq or None for hub events, kind, data, provenance, source.adapter)
PLAN = [
    ("alpha", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Darwin"}, "observed", "collector"),
    ("bravo-1", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, "observed", "collector"),
    ("charlie", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, "observed", "collector"),
    ("delta", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Darwin"}, "observed", "collector"),
    ("echo", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, "observed", "collector"),
    ("echo", 2, "heartbeat", {}, "observed", "collector"),
    ("alpha", 2, "heartbeat", {}, "observed", "collector"),
    ("alpha", 3, "host.sample", "sample", "observed", "sampler"),
    ("bravo-1", 2, "host.sample", "sample", "observed", "sampler"),
    ("charlie", 2, "host.sample", "sample", "observed", "sampler"),
    ("delta", 2, "host.sample", "sample", "observed", "sampler"),
    ("alpha", 4, "proc.start", {"pid": 4101, "start": B - 3600, "tool": "claude", "label": "coordinator"}, "observed", "sampler"),
    ("alpha", 5, "session.start", claude(1, 4101, "coordinator", "busy"), "observed", "claude-register"),
    ("alpha", 6, "session.start", claude(2, 4102, "planning", "busy"), "observed", "claude-register"),
    ("bravo-1", 3, "session.start", claude(3, 5201, "builder-1", "busy"), "observed", "claude-register"),
    ("bravo-1", 4, "session.start", claude(4, 5203, "reviewer-1", "busy"), "observed", "claude-register"),
    ("bravo-1", 5, "session.update", claude(4, 5203, "reviewer-1", "waiting"), "observed", "claude-register"),
    ("charlie", 3, "proc.start", {"pid": 6301, "start": B - 3600, "tool": "codex", "label": "lane-1"}, "observed", "sampler"),
    ("charlie", 4, "session.start", codex(version="9.9"), "observed", "codex-rollout"),
    ("charlie", 5, "turn.start", codex(turn_id="turn-1"), "observed", "codex-rollout"),
    ("charlie", 6, "token.usage", usage(48000, 41000, 7000, 23000, LIMITS_1), "observed", "codex-rollout"),
    ("charlie", 7, "turn.end", codex(turn_id="turn-1", duration_ms=42000), "observed", "codex-rollout"),
    ("charlie", 8, "compaction", codex(window_number=2), "observed", "codex-rollout"),
    ("charlie", 9, "adapter.unsupported", {"adapter": "codex-rollout", "reason": "first line not session_meta"}, "observed", "codex-rollout"),
    ("alpha", 7, "session.update", claude(1, 4101, "coordinator", "idle"), "observed", "claude-register"),
    ("alpha", None, "gap", {"from_seq": 8, "to_seq": 10}, "observed", "hub"),
    ("alpha", 11, "session.update", claude(1, 4101, "coordinator", "busy"), "observed", "claude-register"),
    ("alpha", 12, "proc.start", {"pid": 4109, "start": B + 120, "tool": "claude", "label": "lane-9"}, "observed", "sampler"),
    ("alpha", 13, "session.start", claude(9, 4109, "lane-9", "busy"), "observed", "claude-register"),
    ("alpha", 14, "session.end", claude(9, 4109, "lane-9", "idle"), "observed", "claude-register"),
    ("alpha", 15, "proc.exit", {"pid": 4109, "start": B + 120, "tool": "claude", "label": "lane-9"}, "observed", "sampler"),
    ("delta", 3, "proc.exit", {"pid": 7402, "start": B - 600, "tool": "agy", "label": "agy-helper"}, "inferred", "sampler"),
    ("bravo-1", None, "collector.reset", {"old_epoch": EPOCH["bravo-1"], "new_epoch": BRAVO_NEW}, "observed", "hub"),
    ("bravo-1", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, "observed", "collector"),
    ("bravo-1", 2, "host.sample", "sample", "observed", "sampler"),
    ("bravo-1", 3, "session.start", claude(3, 5201, "builder-1", "busy"), "observed", "claude-register"),
    ("alpha", 16, "heartbeat", {}, "observed", "collector"),
    # ids 38..45: two more Codex turns (cumulative input passes the 200k window; the newest turn's does not) and foxtrot.
    ("charlie", 10, "turn.start", codex(turn_id="turn-2"), "observed", "codex-rollout"),
    ("charlie", 11, "token.usage", usage(150500, 132000, 18500, 61000), "observed", "codex-rollout"),
    ("charlie", 12, "turn.end", codex(turn_id="turn-2", duration_ms=61000), "observed", "codex-rollout"),
    ("foxtrot", 1, "collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, "observed", "collector"),
    ("charlie", 13, "turn.start", codex(turn_id="turn-3"), "observed", "codex-rollout"),
    ("charlie", 14, "token.usage", usage(277000, 246000, 31000, 88000, LIMITS_3), "observed", "codex-rollout"),
    ("charlie", 15, "turn.end", codex(turn_id="turn-3", duration_ms=88000), "observed", "codex-rollout"),
    ("foxtrot", 2, "heartbeat", {}, "observed", "collector"),
]


def events():
    """/history items and SSE data (P1 §7): the flat stored envelope (§3 key order) plus "id" and "ts_ingest"."""
    out, bravo_reset = [], False
    for i, (host, seq, kind, data, prov, adapter) in enumerate(PLAN, 1):
        if kind == "collector.reset":
            bravo_reset = True
        epoch = BRAVO_NEW if host == "bravo-1" and bravo_reset else EPOCH[host]
        ingest = float(round(B + i * 5.0 + INGEST_LAG, 3))
        hub = seq is None
        out.append({"v": 1, "kind": kind, "host_id": host, "epoch": epoch, "boot_id": BOOT[host], "host_seq": seq,
                    "ts": ingest if hub else float(round(B + i * 5.0, 3)),
                    "mono": None if hub else float(round(50000.0 + i * 5.0, 3)), "provenance": prov,
                    "source": {"adapter": adapter, "version": "1"},
                    "data": copy.deepcopy(SAMPLES[HOSTS[host]]) if data == "sample" else data,
                    "id": i, "ts_ingest": ingest})
    return out


STALE_SINCE = {"echo": B + 60.0, "foxtrot": B + 240.0}
OFFSET = {"alpha": 0.0, "bravo-1": 0.42, "charlie": -0.18, "delta": 1.25, "echo": None, "foxtrot": None}


def snapshot(evts):
    """/snapshot (P1 §7). last_seq counts the current epoch only; latest_sample is the host.sample data object."""
    last, sample = {}, {}
    for e in evts:
        h = e["host_id"]
        if e["kind"] == "collector.reset":
            last[h], sample[h] = 0, None
        if e["host_seq"] is not None:
            last[h] = e["host_seq"]
        if e["kind"] == "host.sample":
            sample[h] = e["data"]
    hosts = {}
    for h, mid in HOSTS.items():
        stale = h in STALE_SINCE
        latest = ECHO_OLD if h == "echo" else sample.get(h)
        hosts[h] = {"machine_id": mid, "last_seq": last.get(h, 0), "stale": stale, "stale_since": STALE_SINCE.get(h),
                    "offset_s": OFFSET[h], "sample_fresh": not stale and latest is not None, "latest_sample": latest}
    return {"last_id": evts[-1]["id"], "store_id": STORE_ID, "hosts": hosts}


def dump(name, obj):
    (HERE / name).write_text(json.dumps(obj, indent=1, ensure_ascii=False) + "\n")


def main():
    evts = events()
    machines = machine_list()
    dump("live-basic.json", live_body(machines))
    dump("live-empty.json", live_body([]))
    bad = live_body([])
    bad["machines"] = {"alpha": "not an array"}
    dump("live-bad.json", bad)
    dump("snapshot-basic.json", snapshot(evts))
    dump("history-basic.json", {"events": evts, "next": evts[-1]["id"]})
    line = lambda e: json.dumps(e, separators=(",", ":"), ensure_ascii=False, allow_nan=False)  # noqa: E731
    (HERE / "events-basic.jsonl").write_text("".join(line(e) + "\n" for e in evts))


if __name__ == "__main__":
    main()
