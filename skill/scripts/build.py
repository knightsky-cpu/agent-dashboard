#!/usr/bin/env python3
"""Build the agent dashboard page.

Usage: python3 -I build.py DASHBOARD_DIR

Merges DASHBOARD_DIR/dashboard.json and DASHBOARD_DIR/metrics.json into the
skill's assets/template.html and writes DASHBOARD_DIR/<page>.html (default
agent-dashboard.html). The refresh window comes from dashboard.json "window"
([first_hour, last_hour], default [7, 21]); outside it the page says it is
static until the next morning's first refresh.
"""
import html
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from presence import eligible

TEMPLATE = Path(__file__).resolve().parent.parent / "assets" / "template.html"


def next_refresh(now, first, last):
    if now.hour < first:
        return now.replace(hour=first, minute=0, second=0, microsecond=0)
    if now.hour < last:
        return (now + timedelta(hours=1)).replace(minute=0, second=0, microsecond=0)
    return (now + timedelta(days=1)).replace(hour=first, minute=0, second=0, microsecond=0)


def render(data, title):
    blob = json.dumps(data, ensure_ascii=False).replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    page = TEMPLATE.read_text()
    assert page.count("__LAB_DATA__") == 1 and page.count("__TITLE__") == 2
    subs = {"__TITLE__": html.escape(title), "__LAB_DATA__": blob}
    return re.sub("__TITLE__|__LAB_DATA__", lambda m: subs[m.group(0)], page)


def main():
    if len(sys.argv) != 2:
        print("usage: build.py DASHBOARD_DIR")
        return 2
    folder = Path(sys.argv[1]).resolve()
    data = json.loads((folder / "dashboard.json").read_text())
    metrics_file = folder / "metrics.json"
    data["metrics"] = json.loads(metrics_file.read_text()) if metrics_file.exists() else {}
    data.pop("chat", None)  # the conversation feed is live-only; its file path never goes in a published page
    # Presence has no static reading or agent card; keep it entirely live-only.
    data["machines"] = [machine for machine in data["machines"] if not eligible(machine)]
    for machine in data["machines"]:
        machine.pop("host", None)  # SSH configuration is not display data.
        machine.pop("collector", None)  # collector SSH aliases never go in a published page
        machine.pop("presence", None)  # private names stay out even when presence was ignored
    first, last = data.get("window") or [7, 21]
    now = datetime.now().astimezone()
    data["updated"] = now.isoformat(timespec="minutes")
    data["next"] = next_refresh(now, first, last).isoformat(timespec="minutes")
    data["window"] = [first, last]
    title = data.get("title") or "Agent dashboard"
    page = render(data, title)
    name = Path(str(data.get("page") or "agent-dashboard.html")).name
    if not name.endswith(".html"):
        name = "agent-dashboard.html"
    out = folder / name
    out.write_text(page)
    print("built", out.name, data["updated"], "next", data["next"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
