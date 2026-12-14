#!/usr/bin/env python3
"""Live local view of an agent dashboard.

Usage: python3 -I live.py DASHBOARD_DIR [--port 8790] [--every 5] [--lan]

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
import io
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build import render  # noqa: E402
from snapshot import collect  # noqa: E402
from chat import read_feed  # noqa: E402
import accounts_feed  # noqa: E402
import ops_routes  # noqa: E402
import presence  # noqa: E402
import tailnet  # noqa: E402

# Importing starts no account commands or worker; main configures the approved feed.
ACCOUNTS = accounts_feed.Feed(accounts_feed.subprocess_runner, time.time, enabled=False)

STATE = {"payload": b"{}", "page": b"", "key": None, "phone": None, "hosts": set(), "chat": None,
         "hub": None}
LOCK = threading.Lock()
DEFAULT_EVERY = 5.0
EVERY = [DEFAULT_EVERY]
SSE_POLL = 0.5
SSE_PING = 15.0
SSE_MAX_CLIENTS = 24  # owner, 2026-12-14: room for the six-panel Mac wallpaper on two displays plus the phone
SSE_LOCK = threading.Lock()
SSE_CLIENTS = 0


def start_hub(folder, runner, thread_factory):
    import hub_store
    from hub_pull import Puller, select_machines

    machines = json.loads((Path(folder) / "dashboard.json").read_text())["machines"]
    presence.warn_ignored(machines)
    selected, skipped = select_machines(machines)
    for item in skipped:
        if item["kind"] != "disabled":
            print("collector skipped:", item["kind"], flush=True)
    if not selected:
        return None
    store = hub_store.Store(Path(folder) / ".state" / "hub.sqlite")
    try:
        puller = Puller(store, selected, runner)
        puller.tailnet = tailnet.Feed(machines)
        thread_factory(target=puller.run, args=(threading.Event(),), daemon=True).start()
    except Exception:
        store.db.close()
        raise
    return store, puller


def initialize_hub(folder):
    """Keep startup failure local; the existing dashboard remains available."""
    STATE["hub"] = None
    try:
        from hub_pull import ssh_runner

        STATE["hub"] = start_hub(folder, ssh_runner, threading.Thread)
    except Exception as exc:
        print("hub failed:", type(exc).__name__, flush=True)


def refresh_collectors():
    hub = STATE.get("hub")
    if hub is not None:
        hub[1].request_refresh()


def _hub_json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


def _hub_integer(value):
    if re.fullmatch(r"-?[0-9]{1,19}", value) is None:
        raise ValueError("invalid integer")
    return int(value)


def sse_stream(store, since, write, stopped, sleep, poll=SSE_POLL, ping=SSE_PING):
    """Stream detached store reads; timing and transport are supplied by the caller."""
    write(b"retry: 3000\n\n")
    elapsed = 0.0
    while not stopped():
        minimum, maximum = store.id_range()
        if maximum - since > 10000 or since < minimum - 1 or since > maximum:
            write(("id: %d\nevent: reset\ndata: " % maximum).encode("ascii") +
                  _hub_json({"store_id": store.store_id()}) + b"\n\n")
            return
        for event in store.stream_events_since(since, 1000):
            if stopped():
                return
            write(("id: %d\nevent: %s\ndata: " % (event["id"], event["kind"])).encode("ascii") +
                  _hub_json(event) + b"\n\n")
            since = event["id"]
        if stopped():
            return
        if elapsed >= ping:
            write(b": ping\n\n")
            elapsed = 0.0
            if stopped():
                return
        sleep(poll)
        elapsed += poll


def refresh(folder):
    hub = STATE["hub"]
    hub_snapshot = None
    if hub is not None:
        store, puller = hub
        def hub_snapshot():
            import sqlite3

            try:
                return ({machine["id"]: machine["host_id"] for machine in puller.machines},
                        store.snapshot(time.time(), puller.interval))
            except (sqlite3.Error, OSError) as exc:
                print(type(exc).__name__, flush=True)
                return {}, {"hosts": {}}
    data, metrics = collect(folder, hub=hub_snapshot)
    machines = presence.payload(data["machines"], time.time())
    phone_ids = {m["id"] for m in data["machines"] if presence.eligible(m)}
    metrics = {key: value for key, value in metrics.items() if key not in phone_ids}
    network = dict(data["network"]) if isinstance(data.get("network"), dict) else {}
    feed = getattr(hub[1], "tailnet", None) if hub is not None else None
    network["tailnet"] = feed.snapshot() if isinstance(feed, tailnet.Feed) else None
    payload = json.dumps({"updated": metrics["taken"], "metrics": metrics, "machines": machines,
                          "network": network, "source": data.get("source")},
                         ensure_ascii=False).encode()
    page_data = dict(data, machines=machines, metrics=metrics, live=True, every=EVERY[0],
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
    # UDP connect selects a route without sending a packet.
    import ipaddress

    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(("192.0.2.1", 9))
            ip = sock.getsockname()[0]
        finally:
            sock.close()
        address = ipaddress.IPv4Address(ip)
        if (address.is_loopback or address.is_link_local or
                address in ipaddress.IPv4Network("100.64.0.0/10")):
            return ""
        return ip
    except (OSError, ValueError):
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


def tailnet_name():
    """This computer's validated Tailscale DNS name, or an empty string."""
    for cli in ("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"):
        try:
            out = subprocess.run([cli, "status", "--json"], capture_output=True, text=True, timeout=5)
            if out.returncode != 0:
                continue
            status = json.loads(out.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            continue
        if not isinstance(status, dict) or not isinstance(status.get("Self"), dict):
            continue
        name = status["Self"].get("DNSName")
        if not isinstance(name, str):
            continue
        name = name.rstrip(".")
        if name.endswith(".ts.net") and re.fullmatch(r"[a-z0-9.-]+", name):
            return name
    return ""


class HeaderReader(io.RawIOBase):
    """Limit all header reads to one monotonic deadline, including trickles."""
    def __init__(self, connection):
        self.connection = connection
        self.deadline = None

    def readable(self):
        return True

    def readinto(self, target):
        if self.deadline is not None:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise socket.timeout("request headers expired")
            self.connection.settimeout(remaining)
        return self.connection.recv_into(target)


class Handler(BaseHTTPRequestHandler):
    timeout = 10
    header_timeout = 10

    def setup(self):
        super().setup()
        self.rfile.close()
        self._header_reader = HeaderReader(self.connection)
        self.rfile = io.BufferedReader(self._header_reader)

    def handle_one_request(self):
        self._header_reader.deadline = time.monotonic() + self.header_timeout
        try:
            super().handle_one_request()
        finally:
            self._header_reader.deadline = None

    def parse_request(self):
        try:
            return super().parse_request()
        finally:
            # The total deadline covers headers only, never a long-lived SSE response.
            self._header_reader.deadline = None
            self.connection.settimeout(self.timeout)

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
        hit = ops_routes.respond(path)
        if hit is not None:
            self.send_response(200)
            for name, value in [("Content-Type", hit[1]), ("Content-Length", str(len(hit[0])))] + hit[2]:
                self.send_header(name, value)
            self.end_headers(); self.wfile.write(hit[0]); return
        if ACCOUNTS.send(self, path, query):
            return
        if path in ("/events", "/history", "/snapshot", "/rollups"):
            self.hub_GET(path, query)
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
        nonce = None
        if kind == "text/html; charset=utf-8":
            nonce = secrets.token_urlsafe(18)
            body = body.replace(b"<script", ('<script nonce="' + nonce + '"').encode("ascii"))
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        if nonce is not None:
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'nonce-" + nonce +
                             "'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; "
                             "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def hub_GET(self, path, query):
        hub = STATE["hub"]
        if hub is None:
            self.send_error(404)
            return
        store, puller = hub
        if path == "/rollups":
            self.hub_rollups(store, puller, query)
            return
        try:
            params = parse_qs(query, keep_blank_values=True)
            since = max(0, _hub_integer(params["since"][-1])) if "since" in params else None
            limit = max(1, min(1000, _hub_integer(params.get("limit", ["1000"])[-1])))
            last_event = self.headers.get("Last-Event-ID")
            last_event = max(0, _hub_integer(last_event)) if last_event is not None else None
        except ValueError:
            self.send_error(400)
            return
        if path == "/events":
            cursor = last_event if last_event is not None else since
            if cursor is None:
                cursor = store.id_range()[1]
            self.hub_events(store, cursor)
            return
        if path == "/history":
            since = 0 if since is None else since
            # SQLite ids are signed 64-bit. Larger client cursors have no results.
            events = store.events_since(since, limit) if since < 2 ** 63 else []
            body = _hub_json({"events": events, "next": events[-1]["id"] if events else since})
        else:
            result = store.snapshot(time.time(), puller.interval)
            mappings = {machine["host_id"]: machine["id"] for machine in puller.machines}
            for host_id, host in result["hosts"].items():
                host["machine_id"] = mappings.get(host_id)
            body = _hub_json(result)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def hub_rollups(self, store, puller, query):
        try:
            params = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=3)
            if (set(params) - {"since", "res", "k"}
                    or any(len(values) != 1 for values in params.values())):
                raise ValueError("invalid parameters")
            since_text, res_text = params["since"][0], params["res"][0]
            if (re.fullmatch(r"0|[1-9][0-9]{0,18}", since_text) is None
                    or res_text not in ("60", "900")):
                raise ValueError("invalid parameters")
            since, res = int(since_text), int(res_text)
        except (ValueError, KeyError):
            self.send_error(400)
            return
        now = time.time()
        mappings = {machine["host_id"]: machine["id"] for machine in puller.machines}
        hosts = {host_id: {"machine": mappings.get(host_id), "buckets": buckets}
                 for host_id, buckets in store.activity_rollups(since, res, now).items()}
        body = _hub_json({"res": res, "now": now, "hosts": hosts})
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def hub_events(self, store, since):
        global SSE_CLIENTS
        with SSE_LOCK:
            if SSE_CLIENTS >= SSE_MAX_CLIENTS:
                full = True
            else:
                full = False
                SSE_CLIENTS += 1
        if full:
            self.send_error(503)
            return
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            def write(frame):
                self.wfile.write(frame)
                self.wfile.flush()
            sse_stream(store, since, write, lambda: False, time.sleep)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, socket.timeout):
            pass
        finally:
            with SSE_LOCK:
                SSE_CLIENTS -= 1

    def log_message(self, *args):
        pass


class QuietServer(ThreadingHTTPServer):
    # At most SSE_MAX_CLIENTS (24) event streams leave 8 slots for page/feed reads and slow clients.
    max_connections = 32

    def __init__(self, *args, **kwargs):
        self._connection_slots = threading.BoundedSemaphore(self.max_connections)
        super().__init__(*args, **kwargs)

    def process_request(self, request, client_address):
        if not self._connection_slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._connection_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._connection_slots.release()

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError, TimeoutError, socket.timeout)):
            return
        print(f"request failed: {type(exc).__name__}", flush=True)


def main():
    global ACCOUNTS
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("--port", type=int, default=8790)
    ap.add_argument("--every", type=float, default=DEFAULT_EVERY)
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
        name = tailnet_name()
        if name:
            STATE["hosts"].update((name, f"{name}:443"))
    initialize_hub(folder)
    refresh(folder)
    threading.Thread(target=loop, args=(folder, args.every), daemon=True).start()
    server = QuietServer(("0.0.0.0" if args.lan else "127.0.0.1", port), Handler)
    ACCOUNTS = accounts_feed.Feed(accounts_feed.subprocess_runner, time.time, enabled=True,
                                  cwd=folder / ".state" / "accounts", on_refresh=refresh_collectors)
    accounts_stop = threading.Event()
    if args.lan:
        print(f"live dashboard every {args.every:g}s on the local network{'' if ip else ' (no network address found)'}; "
              f"on this computer open http://127.0.0.1:{port}/?k=... (key in {folder.name}/.live-key)", flush=True)
    else:
        print(f"live dashboard on http://127.0.0.1:{port}/ every {args.every:g}s", flush=True)
    try:
        ACCOUNTS.start(accounts_stop)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        accounts_stop.set()
        ACCOUNTS._wake.set()
    return 0


if __name__ == "__main__":
    sys.exit(main())
