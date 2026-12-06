#!/usr/bin/env python3
"""Live local view of an agent dashboard.

Usage: python3 -I live.py DASHBOARD_DIR [--port 8790] [--every 15] [--lan]

Serves the dashboard on http://127.0.0.1:PORT/ (this computer only) and a live
feed at /live.json. A background thread re-reads dashboard.json and runs the
read-only probes every EVERY seconds, so CPU, memory and agent processes update
in place while the agent records come from dashboard.json as usual.

With --lan it also listens on the local network so a phone on the same Wi-Fi
can open it. Every request must then carry the access key (?k=...), kept in
DASHBOARD_DIR/.live-key (made once, mode 600). /phone.json, which returns the
phone link, answers only a browser on this computer. Requests addressed to any
other host name are refused (DNS rebinding). Serves nothing else.
"""
import argparse
import hmac
import json
import os
import secrets
import stat
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build import render  # noqa: E402
from snapshot import collect  # noqa: E402
from chat import read_feed  # noqa: E402

STATE = {"payload": b"{}", "page": b"", "key": None, "phone": None, "hosts": set(), "chat": None}
LOCK = threading.Lock()
EVERY = [15.0]


def refresh(folder):
    data, metrics = collect(folder)
    payload = json.dumps({"updated": metrics["taken"], "metrics": metrics, "machines": data["machines"],
                          "network": data.get("network"), "source": data.get("source")},
                         ensure_ascii=False).encode()
    page_data = dict(data, metrics=metrics, live=True, every=EVERY[0],
                     updated=datetime.now().astimezone().isoformat(timespec="seconds"))
    chat = data.get("chat") if isinstance(data.get("chat"), dict) else None
    page_data["chat"] = {"title": chat.get("title", "Conversation")} if chat else None
    page = render(page_data, data.get("title") or "Agent dashboard").encode()
    with LOCK:
        STATE["payload"], STATE["page"] = payload, page
        STATE["chat"] = chat


def loop(folder, every):
    while True:
        started = time.monotonic()
        try:
            refresh(folder)
        except Exception as exc:  # keep serving the last good state
            print("refresh failed:", type(exc).__name__, flush=True)
        time.sleep(max(2.0, every - (time.monotonic() - started)))


def access_key(folder):
    key_file = folder / ".live-key"
    if key_file.exists():
        if stat.S_IMODE(key_file.stat().st_mode) & 0o077:
            os.chmod(key_file, 0o600)
        key = key_file.read_text().strip()
        if len(key) >= 16:
            return key
    key = secrets.token_urlsafe(18)
    tmp = folder / ".live-key.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(key)
    os.replace(tmp, key_file)
    return key


def lan_ip():
    for iface in ("en0", "en1"):
        try:
            ip = subprocess.run(["ipconfig", "getifaddr", iface], capture_output=True, text=True, timeout=5).stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            ip = ""
        if ip:
            return ip
    return ""


def tailnet_ip():
    """This computer's Tailscale IPv4 address, or "" when Tailscale is absent or not connected."""
    for cli in ("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"):
        try:
            out = subprocess.run([cli, "ip", "-4"], capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            continue
        ip = out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else ""
        if ip.startswith("100."):
            return ip
    return ""


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def do_GET(self):
        host = (self.headers.get("Host") or "").lower()
        if host not in STATE["hosts"]:
            self.send_error(404)
            return
        path, _, query = self.path.partition("?")
        key = STATE["key"]
        if key is not None:
            given = ""
            for part in query.split("&"):
                if part.startswith("k="):
                    given = part[2:]
            if not hmac.compare_digest(given.encode(), key.encode()):
                self.send_error(404)
                return
        body = kind = None
        with LOCK:
            if path in ("/", "/index.html"):
                body, kind = STATE["page"], "text/html; charset=utf-8"
            elif path == "/live.json":
                body, kind = STATE["payload"], "application/json"
            elif path == "/chat.json" and STATE["chat"]:
                chat = STATE["chat"]
                body, kind = None, "application/json"
            elif path == "/phone.json" and STATE["phone"] and self.client_address[0] in ("127.0.0.1", "::1"):
                body, kind = json.dumps({"url": STATE["phone"]}).encode(), "application/json"
        if path == "/chat.json" and kind == "application/json" and body is None:
            try:
                items = read_feed(chat.get("transcript", ""))
            except Exception:
                items = []
            body = json.dumps({"title": chat.get("title", "Conversation"), "items": items}, ensure_ascii=False).encode()
        if body is None:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class QuietServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError, TimeoutError)):
            return
        print(f"request failed: {type(exc).__name__}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("--port", type=int, default=8790)
    ap.add_argument("--every", type=float, default=15.0)
    ap.add_argument("--lan", action="store_true", help="also serve on the local network, with an access key")
    args = ap.parse_args()
    folder = Path(args.folder).expanduser().resolve()
    EVERY[0] = args.every
    port = args.port
    STATE["hosts"] = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}
    ip = ""
    if args.lan:
        STATE["key"] = access_key(folder)
        ip = lan_ip()
        if ip:
            STATE["hosts"].add(f"{ip}:{port}")
            STATE["phone"] = f"http://{ip}:{port}/?k={STATE['key']}"
        # On Tailscale, the phone link uses this computer's tailnet address, so the same link
        # works at home and away. Only devices on the owner's tailnet can reach it.
        ts = tailnet_ip()
        if ts:
            STATE["hosts"].add(f"{ts}:{port}")
            STATE["phone"] = f"http://{ts}:{port}/?k={STATE['key']}"
            ip = ip or ts
    refresh(folder)
    threading.Thread(target=loop, args=(folder, args.every), daemon=True).start()
    server = QuietServer(("0.0.0.0" if args.lan else "127.0.0.1", port), Handler)
    if args.lan:
        print(f"live dashboard every {args.every:g}s on the local network{'' if ip else ' (no network address found)'}; "
              f"on this computer open http://127.0.0.1:{port}/?k=... (key in {folder.name}/.live-key) and use Open on phone", flush=True)
    else:
        print(f"live dashboard on http://127.0.0.1:{port}/ every {args.every:g}s", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
