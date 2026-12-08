"""Regenerate live-crowded.json: a real-shaped lab for the Pipeline views (PW4b). Deterministic; every value is invented.

Usage: python3 -I tests/fixtures/p4/make_crowded.py

The file is one bundle, {"live": <a /live.json body>, "snapshot": <a /snapshot body>, "events": [<flat /history items>]},
which `tests/tools/ops_dev_server.py --live tests/fixtures/p4/live-crowded.json` serves in place of the basic fixtures.
- alpha: 40 worktrees. main has one busy agent, two lanes have agents, 37 have none (mixed kinds and ages, one missing).
- bravo and charlie: 8 and 10 agents; their samples report links, but most of their processes carry no "wt" key.
- delta: links not reported (no "wt" key at all). echo: stale, with an older sample.
- A waiting agent (reviewer-1 on alpha) and a failed tool (builder-1 on alpha, the last event).
"""
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("p4_make_fixtures", HERE / "make_fixtures.py")
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)

B = base.B
STORE_ID = "c40dded0c0ffee42"
HOSTS = ["alpha", "bravo", "charlie", "delta", "echo"]
EPOCH = {h: h[0] * 28 + "%04d" % (i + 21) for i, h in enumerate(HOSTS)}
BOOT = {h: "00000000-0000-4000-8000-0000000001%02d" % (i + 1) for i, h in enumerate(HOSTS)}
COLORS = {"alpha": "#00e5ff", "bravo": "#ff2bd6", "charlie": "#a6ff00", "delta": "#9d7bff", "echo": "#ff5a6e"}
END = B + 600.0  # the newest event's ingest time; worktree ages are measured back from here


def wid(host, n):
    return "%s%010x" % ({"alpha": "a1", "bravo": "b2", "charlie": "c3", "delta": "d4", "echo": "e5"}[host], n)


def wt(host, n, name, kind, branch=None, detached=None, missing=False, age_s=3600):
    return {"id": wid(host, n), "name": name, "kind": kind, "branch": branch, "detached": detached,
            "missing": missing, "head_mtime": float(round(END - age_s, 3))}


# ---- alpha: one repo with 40 worktrees ----
LANES = ["holo-polish", "runlog", "account-info", "terminal-gw", "web-fixes", "hooks", "swift-app", "pairing",
         "collector", "ring-max", "board-rail", "orbit-fix", "chip-rows", "dry-dock", "tap-guard", "card-top"]
ALPHA_WT = [wt("alpha", 0, "lab", "main", "main", age_s=1800),
            wt("alpha", 1, "lane-holo-polish", "linked", "p4/holo-polish", age_s=240),
            wt("alpha", 2, "lane-runlog", "linked", "p4/runlog", age_s=900)]
for i in range(37):
    n = i + 3
    age = [300, 2400, 7200, 20000, 90000, 200000, 600000, 1500000][i % 8] + i * 97
    if i % 3 == 2:
        ALPHA_WT.append(wt("alpha", n, "review-a%02d" % (60 + i), "clone", detached="%07x" % (0xa1b2c3 + i * 4099), age_s=age))
    elif i % 7 == 6:
        ALPHA_WT.append(wt("alpha", n, "scratch-%02d" % i, "scratch", "tmp/scratch-%02d" % i, age_s=age))
    else:
        k = i + 2  # the first two names belong to the lanes with agents
        lane = LANES[k % len(LANES)] + ("" if k < len(LANES) else "-b" if k < 2 * len(LANES) else "-c")
        ALPHA_WT.append(wt("alpha", n, "lane-" + lane, "linked", "p4/" + lane, missing=(i == 4), age_s=age))
assert len(ALPHA_WT) == 40

INVENTORY = {
    "alpha": [("lab", ALPHA_WT)],
    "bravo": [("lab", [wt("bravo", 0, "lab", "main", "main", age_s=5400)]
               + [wt("bravo", n, "lane-" + s, "linked", "p4/" + s, age_s=a)
                  for n, (s, a) in enumerate([("import", 600), ("settings", 4000), ("search", 30000),
                                              ("cache", 90000), ("export", 400000)], 1)])],
    "charlie": [("lab", [wt("charlie", 0, "lab", "main", "main", age_s=7200),
                         wt("charlie", 1, "lane-c1", "linked", "p4/c1-cache", age_s=1200),
                         wt("charlie", 2, "lane-c2", "linked", "p4/c2-search", age_s=50000)]),
                ("tools", [wt("charlie", 3, "tools", "main", "main", age_s=900000),
                           wt("charlie", 4, "review-c9", "clone", detached="9c0ffee", age_s=3000)])],
    "delta": [("lab", [wt("delta", 0, "lab", "main", "main", age_s=3600),
                       wt("delta", 1, "lane-d1", "linked", "p4/d1-docs", age_s=8000),
                       wt("delta", 2, "lane-d2", "linked", "p4/d2-themes", age_s=100000),
                       wt("delta", 3, "review-d4", "clone", detached="d4d4d4d", age_s=500)])],
    "echo": [("lab", [wt("echo", 0, "lab", "main", "main", age_s=200000),
                      wt("echo", 1, "lane-e1", "linked", "p4/e1-packaging", age_s=300000),
                      wt("echo", 2, "lane-e2", "linked", "p4/e2-installer", age_s=400000)])],
}

# (record name, record kind, record status, process act or None for no process, pid, wt: id, None, or "nokey")
AGENTS = {
    "alpha": [("Coordinator", "coord", "busy", "busy", 4201, wid("alpha", 0)),
              ("Owner", "human", "idle", None, 0, None),
              ("builder-1", "build", "busy", "busy", 4211, wid("alpha", 1)),
              ("builder-2", "build", "idle", "idle", 4212, wid("alpha", 1)),
              ("reviewer-1", "verify", "wait", "wait", 4213, wid("alpha", 2)),
              ("planning", "plan", "idle", "idle", 4202, None)],
    "bravo": [("builder-3", "build", "busy", "busy", 5301, wid("bravo", 1)),
              ("builder-4", "build", "busy", "busy", 5302, "nokey"),
              ("builder-5", "build", "idle", "idle", 5303, "nokey"),
              ("reviewer-2", "verify", "busy", "busy", 5304, "nokey"),
              ("reviewer-3", "verify", "idle", "idle", 5305, "nokey"),
              ("cx-lane-6", "codex", "busy", "busy", 5306, wid("bravo", 2)),
              ("cx-lane-7", "codex", "idle", "idle", 5307, "nokey"),
              ("merger", "merge", "idle", None, 0, None)],
    "charlie": [("lane-1", "codex", "busy", "busy", 6401, wid("charlie", 1)),
                ("lane-2", "codex", "busy", "busy", 6402, "nokey"),
                ("lane-3", "codex", "idle", "idle", 6403, "nokey"),
                ("lane-4", "codex", "busy", "busy", 6404, "nokey"),
                ("lane-5", "codex", "idle", "idle", 6405, "nokey"),
                ("agy-rev-1", "agy", "busy", "busy", 6406, "nokey"),
                ("agy-rev-2", "agy", "idle", "idle", 6407, "nokey"),
                ("gemini-rev", "agy", "idle", "idle", 6408, "nokey"),
                ("swift-1", "build", "busy", "busy", 6409, wid("charlie", 3)),
                ("harness", "coord", "idle", None, 0, None)],
    "delta": [("agy-reviewer", "agy", "busy", "busy", 7501, "nokey"),
              ("docs-lane", "codex", "idle", "idle", 7502, "nokey"),
              ("theme-lane", "codex", "busy", "busy", 7503, "nokey")],
    "echo": [("builder-8", "build", "busy", "busy", 8601, wid("echo", 1)),
             ("lane-9", "codex", "busy", "busy", 8602, wid("echo", 2))],
}
TOOL = {"coord": "claude", "human": "claude", "build": "claude", "verify": "claude", "plan": "claude", "merge": "claude",
        "codex": "codex", "agy": "agy"}


def sample(host, darwin, cores, mem, pct, load, cpu):
    procs = []
    for name, kind, _status, act, pid, link in AGENTS[host]:
        if act is None:
            continue
        p = base.proc(TOOL[kind], name.lower(), act, "observed", 9.0 if act == "busy" else 0.2, [pid],
                      state={"busy": "busy", "wait": "waiting"}.get(act, "idle"))
        if host != "delta" and link != "nokey":
            p["wt"] = link
        procs.append(p)
    return base.metric(darwin, cores, mem, pct, load, cpu, procs)


SAMPLES = {"alpha": sample("alpha", True, 10, 32, 52, [3.1, 2.8, 2.5], 38.0),
           "bravo": sample("bravo", False, 16, 64, 61, [6.4, 6.0, 5.6], 57.0),
           "charlie": sample("charlie", False, 12, 32, 66, [7.2, 6.9, 6.1], 64.0),
           "delta": sample("delta", True, 8, 16, 33, [1.4, 1.2, 1.1], 18.0),
           "echo": sample("echo", False, 8, 16, 30, [1.0, 1.1, 1.2], 14.0)}


def machines():
    out = []
    for host, name, os_ in [("alpha", "Alpha", "macOS"), ("bravo", "Bravo", "Linux"), ("charlie", "Charlie", "Linux"),
                            ("delta", "Delta", "macOS"), ("echo", "Echo", "Linux")]:
        recs = []
        for n, kind, status, _act, _pid, _link in AGENTS[host]:
            a = {"name": n, "kind": kind, "status": status, "title": "Lane work", "desc": "Invented agent."}
            if kind == "human":
                a["match"] = False
            recs.append(a)
        out.append({"id": host, "name": name, "os": os_, "role": "lab machine", "color": COLORS[host],
                    "host": "example-host", "agents": recs})
    return out


SESSION = "aaaaaaaa-0000-4000-8000-0000000004b1"


def events():
    plan = []
    for h in HOSTS:
        plan.append((h, "collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, "collector"))
    for h in HOSTS[:4]:
        plan.append((h, "host.sample", SAMPLES[h], "sampler"))
    hook = {"harness": "claude", "session_id": SESSION, "hook_pid": 4211, "tool_use_id": "toolu-0001", "tool_name": "Bash"}
    plan += [("alpha", "session.start", base.claude(41, 4211, "builder-1", "busy"), "claude-register"),
             ("alpha", "tool.start", dict(hook), "claude-hook"),
             ("bravo", "heartbeat", {}, "collector"),
             ("alpha", "tool.end", dict(hook, ok=False), "claude-hook")]
    out, seq = [], {}
    first = END - 5.0 * (len(plan) - 1)
    for i, (h, kind, data, adapter) in enumerate(plan, 1):
        seq[h] = seq.get(h, 0) + 1
        ingest = float(round(first + (i - 1) * 5.0, 3))
        out.append({"v": 1, "kind": kind, "host_id": h, "epoch": EPOCH[h], "boot_id": BOOT[h], "host_seq": seq[h],
                    "ts": float(round(ingest - base.INGEST_LAG, 3)), "mono": float(round(70000.0 + i * 5.0, 3)),
                    "provenance": "observed", "source": {"adapter": adapter, "version": "1"}, "data": data,
                    "id": i, "ts_ingest": ingest})
    return out


def snapshot(evts):
    hosts = {}
    for h in HOSTS:
        stale = h == "echo"
        hosts[h] = {"machine_id": h, "last_seq": sum(1 for e in evts if e["host_id"] == h), "stale": stale,
                    "stale_since": END - 1800.0 if stale else None, "offset_s": None if stale else 0.0,
                    "sample_fresh": not stale, "latest_sample": SAMPLES[h],
                    "worktrees": {"repos": [{"repo": r, "worktrees": ws} for r, ws in INVENTORY[h]]}}
    return {"last_id": evts[-1]["id"], "store_id": STORE_ID, "hosts": hosts}


def main():
    evts = events()
    ms = machines()
    live = base.live_body(ms)
    live["metrics"] = {"taken": live["metrics"]["taken"]}
    for m in ms:
        live["metrics"][m["id"]] = base.no_pids(SAMPLES[m["id"]]) if m["id"] != "echo" else {"ok": False, "procs": None}
    for v in live["metrics"].values():
        if isinstance(v, dict):
            for p in v.get("procs") or []:
                p.pop("wt", None)
    bundle = {"live": live, "snapshot": snapshot(evts), "events": evts}
    (HERE / "live-crowded.json").write_text(json.dumps(bundle, indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
