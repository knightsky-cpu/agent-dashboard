#!/usr/bin/env python3
"""Create a new agent dashboard folder with a starter dashboard.json.

Usage: python3 -I new_dashboard.py NAME [--title TITLE] [--no-chat]

Makes ~/agent-dashboard/NAME/ (mode 700) and writes dashboard.json with this
computer as the first machine and, unless --no-chat, the live conversation
feed pointed at the Claude Code session that runs this script (found through
the session register, ~/.claude/sessions/<pid>.json, never *.key). Refuses to
overwrite an existing dashboard.json. Prints the folder and what to fill in.
"""
import argparse
import json
import os
import platform
import re
import subprocess
import sys
from pathlib import Path

HOME = Path.home()


def parent_pids():
    pid = os.getpid()
    for _ in range(40):
        try:
            out = subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout.strip()
            pid = int(out)
        except (ValueError, OSError, subprocess.TimeoutExpired):
            return
        if pid <= 1:
            return
        yield pid


def current_session():
    reg = HOME / ".claude" / "sessions"
    for pid in parent_pids():
        f = reg / f"{pid}.json"
        if f.exists():
            try:
                d = json.loads(f.read_text())
            except (OSError, ValueError):
                return None
            sid, cwd = d.get("sessionId"), d.get("cwd")
            if not (sid and cwd):
                return None
            slug = re.sub(r"[^A-Za-z0-9]", "-", cwd)
            transcript = HOME / ".claude" / "projects" / slug / f"{sid}.jsonl"
            if transcript.exists():
                rel = "~/" + str(transcript.relative_to(HOME))
                return {"title": d.get("name") or "This conversation", "transcript": rel}
            return None
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("name", help="folder name under ~/agent-dashboard, letters, digits and dashes")
    ap.add_argument("--title", default=None)
    ap.add_argument("--no-chat", action="store_true")
    args = ap.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,40}", args.name):
        print("name must be lowercase letters, digits and dashes")
        return 2
    root = HOME / "agent-dashboard"
    root.mkdir(mode=0o700, exist_ok=True)
    folder = root / args.name
    folder.mkdir(mode=0o700, exist_ok=True)
    cfg = folder / "dashboard.json"
    if cfg.exists():
        print(f"{cfg} already exists; not overwritten")
        return 1
    title = args.title or args.name.replace("-", " ").capitalize()
    local_os = {"Darwin": "macOS", "Linux": "Linux"}.get(platform.system(), platform.system())
    data = {
        "title": title,
        "page": f"{args.name}.html",
        "network": {"name": "Network switch", "sub": "Local network", "phrase": "the network"},
        "source": "Agents from this conversation's records, not a live read.",
        "window": [7, 21],
        "machines": [{"id": "local", "name": "This computer", "host": "local", "os": local_os, "role": "", "agents": []}],
    }
    if not args.no_chat:
        chat = current_session()
        if chat:
            data["chat"] = chat
    cfg.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    print(f"created {folder}")
    print("chat feed:", "on (" + data["chat"]["title"] + ")" if "chat" in data else "off (no session register found)")
    print("next: fill in machines and agents in dashboard.json, then snapshot, build, publish, schedule and start the live server")
    return 0


if __name__ == "__main__":
    sys.exit(main())
