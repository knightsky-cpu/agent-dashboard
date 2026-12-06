#!/usr/bin/env python3
"""Add (or update) the live dashboard server entry in a project's preview config.

Usage: python3 -I add_live_server.py PROJECT_DIR DASHBOARD_DIR [--port N] [--local-only]

Writes one entry named "agent-dashboard-<folder name>" into
PROJECT_DIR/.claude/launch.json (creating the file if needed, keeping every
other entry), running live.py on DASHBOARD_DIR. By default it serves the local
network with an access key (--lan) so a phone on the same Wi-Fi can open it;
--local-only keeps it on 127.0.0.1. If no port is given, the first port from
8790 that no other entry uses is chosen. Prints the entry name and port; start
it with the preview tool (preview_start), never from a shell.
"""
import argparse
import json
import sys
from pathlib import Path

LIVE = Path(__file__).resolve().parent / "live.py"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("folder")
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--local-only", action="store_true")
    args = ap.parse_args()
    project = Path(args.project).expanduser().resolve()
    folder = Path(args.folder).expanduser().resolve()
    if not (folder / "dashboard.json").exists():
        print(f"no dashboard.json in {folder}")
        return 2
    cfg_path = project / ".claude" / "launch.json"
    cfg = {"version": "0.0.1", "configurations": []}
    if cfg_path.exists():
        cfg = json.loads(cfg_path.read_text())
        cfg.setdefault("configurations", [])
    name = f"agent-dashboard-{folder.name}"
    others = [c for c in cfg["configurations"] if c.get("name") != name]
    used = {c.get("port") for c in others}
    port = args.port
    if port is None:
        mine = next((c for c in cfg["configurations"] if c.get("name") == name), None)
        port = mine.get("port") if mine and mine.get("port") not in used else None
    if port is None:
        port = 8790
        while port in used:
            port += 1
    run_args = ["-I", str(LIVE), str(folder), "--port", str(port)]
    if not args.local_only:
        run_args.append("--lan")
    entry = {"name": name, "runtimeExecutable": "python3", "runtimeArgs": run_args, "port": port}
    cfg["configurations"] = others + [entry]
    cfg_path.parent.mkdir(exist_ok=True)
    tmp = cfg_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(cfg, indent=2) + "\n")
    tmp.replace(cfg_path)
    print(f"entry {name} on port {port}{' (local network, key required)' if not args.local_only else ' (this computer only)'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
