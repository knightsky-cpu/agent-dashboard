#!/usr/bin/env python3
"""Dev and test server for the P4 ops page. Synthetic fixtures only; binds 127.0.0.1.

Usage: python3 -I tests/tools/ops_dev_server.py --port 8840 [--live FILE] [--every 2]
                                                [--no-collector] [--key K] [--seed 1] [--retain 0]

Serves skill/scripts/ops_routes.py routes (imported lazily; 500 while it is missing), /live.json
from a fixture with deterministic CPU jitter, /accounts.json with the disabled feed body, and the P1 hub routes (docs: P1 design §7) unless
--no-collector, which makes them 404. The modelled hub store holds events-basic.jsonl (ids 1..N) at
start and gains one replayed event every --every seconds (ids N+1, N+2, ...: the fixture looped with
ts, ts_ingest and host_seq moved forward). /history and SSE data carry the same flat object (stored
envelope + id + ts_ingest). /snapshot is snapshot-basic.json with last_id = the current max id.
--retain N models pruning: only the newest N ids are kept (min_id); 0 keeps everything.
With --key every request needs ?k=K, as in live.py. Prints only the URL.
--live may also name a bundle, {"live": <body>, "snapshot": <body>, "events": [<items>]} (PW4b: live-crowded.json),
whose snapshot and events replace snapshot-basic.json and events-basic.jsonl; its times move forward together so
its newest event lands at server start.
"""
import argparse
import copy
import hmac
import importlib
import json
import random
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "fixtures" / "p4"
SCRIPTS = ROOT / "skill" / "scripts"
PORTS = range(8800, 8850)
SSE_PING = 15.0
MAX_CLIENTS = 8
BASE_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff"}


def merge_headers(base, extra):
    """Return (name, value) pairs: base first, then extra (a dict or a list of pairs, as
    ops_routes.respond() returns in its third item); a later name replaces an earlier one, case-insensitively."""
    merged = {}
    for pairs in (base.items(), extra.items() if isinstance(extra, dict) else (extra or ())):
        for k, v in pairs:
            merged[k.lower()] = (k, v)
    return list(merged.values())

CFG = {"live": None, "live_body": None, "every": 2.0, "collector": True, "key": None, "seed": 1, "hosts": set(), "t0": 0.0, "retain": 0}
STATE = {"requests": 0, "clients": 0}
LOCK = threading.Lock()


def load_events():
    lines = (FIXTURES / "events-basic.jsonl").read_text().splitlines()
    return [json.loads(s) for s in lines if s.strip()]


EVENTS = load_events()  # flat items: stored envelope + "id" + "ts_ingest" (P1 §7)
SNAPSHOT = json.loads((FIXTURES / "snapshot-basic.json").read_text())
SPAN = EVENTS[-1]["ts_ingest"] - EVENTS[0]["ts_ingest"] + 5.0
RESET_SPAN = 10000


def replayed(n):
    """Item n (1-based) of the modelled store: ids 1..N are the fixture; loop k moves id, ts, ts_ingest and
    mono, host_seq (and a gap's seqs) forward."""
    k, i = divmod(n - 1, len(EVENTS))
    e = copy.deepcopy(EVENTS[i])
    if k:
        e["ts"] = float(round(e["ts"] + k * SPAN, 3))
        e["ts_ingest"] = float(round(e["ts_ingest"] + k * SPAN, 3))
        if e["host_seq"] is not None:
            e["host_seq"] += k * 1000
            e["mono"] = float(round(e["mono"] + k * SPAN, 3))
        if e["kind"] == "gap":
            e["data"] = {"from_seq": e["data"]["from_seq"] + k * 1000, "to_seq": e["data"]["to_seq"] + k * 1000}
    e["id"] = n
    return e


def current_max():
    return len(EVENTS) + max(0, int((time.time() - CFG["t0"]) / CFG["every"]))


def min_id_for(top, retain):
    """Smallest id still stored: everything with retain 0, else the newest `retain` ids."""
    return 1 if retain <= 0 else max(1, top - retain + 1)


def reset_needed(since, min_id, max_id):
    """P1 §7: reset when max_id - since > 10000, since < min_id - 1, or since > max_id (store recreated)."""
    return max_id - since > RESET_SPAN or since < min_id - 1 or since > max_id


def reset_frame(max_id, store_id):
    data = json.dumps({"store_id": store_id}, separators=(",", ":"))
    return ("event: reset\nid: %d\ndata: %s\n\n" % (max_id, data)).encode()


def event_frame(item):
    data = json.dumps(item, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return ("id: %d\nevent: %s\ndata: %s\n\n" % (item["id"], item["kind"], data)).encode()


def history_body(since, limit, top, min_id):
    start = max(since + 1, min_id)
    events = [replayed(n) for n in range(start, min(top, start + limit - 1) + 1)]
    return {"events": events, "next": events[-1]["id"] if events else since}


def snapshot_body(top):
    body = copy.deepcopy(SNAPSHOT)
    body["last_id"] = top
    return body


def select_fixture(path, now):
    """Fixture selection for --live: a plain /live.json body keeps the basic snapshot and events; a bundle
    {"live", "snapshot", "events"} replaces all three, every time in it moved by one shift so its newest event is `now`
    (worktree ages, the stale stamp and a recent tool failure stay as the fixture built them)."""
    global EVENTS, SNAPSHOT, SPAN
    body = json.loads(Path(path).read_text())
    if not (isinstance(body, dict) and set(body) == {"live", "snapshot", "events"}):
        CFG["live_body"] = None
        return
    shift = now - max(e["ts_ingest"] for e in body["events"])
    move = lambda t: float(round(t + shift, 3)) if isinstance(t, (int, float)) and not isinstance(t, bool) else t  # noqa: E731
    for e in body["events"]:
        e["ts"], e["ts_ingest"] = move(e["ts"]), move(e["ts_ingest"])
    for host in body["snapshot"]["hosts"].values():
        host["stale_since"] = move(host.get("stale_since"))
        for repo in ((host.get("worktrees") or {}).get("repos") or []):
            for w in repo.get("worktrees") or []:
                w["head_mtime"] = move(w.get("head_mtime"))
    CFG["live_body"] = body["live"]
    EVENTS, SNAPSHOT = body["events"], body["snapshot"]
    SPAN = EVENTS[-1]["ts_ingest"] - EVENTS[0]["ts_ingest"] + 5.0


def jittered_live():
    body = copy.deepcopy(CFG["live_body"]) if CFG.get("live_body") is not None else json.loads(Path(CFG["live"]).read_text())
    with LOCK:
        STATE["requests"] += 1
        n = STATE["requests"]
    rng = random.Random("%s:%d" % (CFG["seed"], n))
    clamp = lambda v: round(max(0.0, min(100.0, v)), 1)  # noqa: E731
    metrics = body.get("metrics") if isinstance(body.get("metrics"), dict) else {}
    for key in sorted(metrics):
        x = metrics[key]
        if not isinstance(x, dict) or not x.get("ok"):
            continue
        sys_ = x.get("sys") or {}
        if isinstance(sys_.get("cpu_pct"), (int, float)):
            sys_["cpu_pct"] = clamp(sys_["cpu_pct"] + rng.uniform(-4, 4))
        if isinstance(sys_.get("cores"), list):
            sys_["cores"] = [clamp(c + rng.uniform(-6, 6)) for c in sys_["cores"]]
        for p in x.get("procs") or []:
            p["cpu"] = clamp(p.get("cpu", 0) + rng.uniform(-1.5, 1.5))
    return json.dumps(body, ensure_ascii=False).encode()


def int_param(query, name):
    """(value or None, ok)."""
    for part in query.split("&"):
        if part.startswith(name + "="):
            try:
                return int(part[len(name) + 1:]), True
            except ValueError:
                return None, False
    return None, True


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def do_GET(self):
        if (self.headers.get("Host") or "").lower() not in CFG["hosts"]:
            return self.send_error(404)
        path, _, query = self.path.partition("?")
        if CFG["key"] is not None:
            given = ""
            for part in query.split("&"):
                if part.startswith("k="):
                    given = part[2:]
            if not hmac.compare_digest(given.encode(), CFG["key"].encode()):
                return self.send_error(404)
        if path == "/accounts.json":
            if str(SCRIPTS) not in sys.path:
                sys.path.insert(0, str(SCRIPTS))
            accounts = importlib.import_module("accounts_feed")
            feed = accounts.Feed(accounts.subprocess_runner, time.time, enabled=False)
            feed.send(self, path, query)
            return
        if path == "/live.json":
            return self.reply(jittered_live(), "application/json")
        if path in ("/snapshot", "/history", "/events"):
            if not CFG["collector"]:
                return self.send_error(404)
            if path == "/snapshot":
                return self.reply(json.dumps(snapshot_body(current_max()), ensure_ascii=False).encode(), "application/json")
            if path == "/history":
                return self.history(query)
            return self.events(query)
        self.ops(path)

    def reply(self, body, kind, extra=None):
        self.send_response(200)
        self.send_header("Content-Type", kind)
        for k, v in merge_headers(BASE_HEADERS, extra):
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def ops(self, path):
        try:
            if str(SCRIPTS) not in sys.path:
                sys.path.insert(0, str(SCRIPTS))
            routes = importlib.import_module("ops_routes")
        except ImportError:
            return self.send_error(500, "ops_routes not available")
        got = routes.respond(path)
        if got is None:
            return self.send_error(404)
        body, kind, extra = got
        self.reply(body, kind, extra)

    def history(self, query):
        since, ok1 = int_param(query, "since")
        limit, ok2 = int_param(query, "limit")
        if not (ok1 and ok2):
            return self.send_error(400)
        since = max(0, since or 0)
        limit = min(1000, max(1, 1000 if limit is None else limit))
        top = current_max()
        body = history_body(since, limit, top, min_id_for(top, CFG["retain"]))
        self.reply(json.dumps(body, ensure_ascii=False, allow_nan=False).encode(), "application/json")

    def events(self, query):
        since, ok = int_param(query, "since")
        header = self.headers.get("Last-Event-ID")
        if header is not None:
            try:
                since = int(header)
            except ValueError:
                ok = False
        if not ok:
            return self.send_error(400)
        with LOCK:
            full = STATE["clients"] >= MAX_CLIENTS
            STATE["clients"] += 0 if full else 1
        if full:
            return self.send_error(503)
        try:
            self.stream(current_max() if since is None else max(0, since))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            pass
        finally:
            with LOCK:
                STATE["clients"] -= 1

    def stream(self, sent):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        for k, v in BASE_HEADERS.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(b"retry: 3000\n\n")
        self.wfile.flush()
        last_write = time.monotonic()
        while True:
            top = current_max()
            if reset_needed(sent, min_id_for(top, CFG["retain"]), top):
                self.wfile.write(reset_frame(top, SNAPSHOT["store_id"]))
                self.wfile.flush()
                return
            while sent < top:
                sent += 1
                self.wfile.write(event_frame(replayed(sent)))
                last_write = time.monotonic()
            if time.monotonic() - last_write >= SSE_PING:
                self.wfile.write(b": ping\n\n")
                last_write = time.monotonic()
            self.wfile.flush()
            time.sleep(min(CFG["every"], 1.0))

    def log_message(self, *args):
        pass


class QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        print("request failed: %s" % type(sys.exc_info()[1]).__name__, file=sys.stderr, flush=True)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--live", default=str(FIXTURES / "live-basic.json"))
    ap.add_argument("--every", type=float, default=2.0)
    ap.add_argument("--no-collector", action="store_true")
    ap.add_argument("--key")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--retain", type=int, default=0)
    args = ap.parse_args(argv)
    if args.port not in PORTS:
        print("port must be in 8800-8849", file=sys.stderr)
        return 2
    if args.every <= 0:
        print("--every must be positive", file=sys.stderr)
        return 2
    if args.retain < 0:
        print("--retain must be 0 or more", file=sys.stderr)
        return 2
    CFG.update(live=args.live, every=args.every, collector=not args.no_collector, key=args.key, seed=args.seed,
               retain=args.retain, t0=time.time(), hosts={"127.0.0.1:%d" % args.port, "localhost:%d" % args.port})
    select_fixture(args.live, CFG["t0"])
    server = QuietServer(("127.0.0.1", args.port), Handler)
    print("http://127.0.0.1:%d/ops%s" % (args.port, "?k=" + args.key if args.key else ""), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
