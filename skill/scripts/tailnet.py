"""Bounded, address-free tailnet telemetry; commands run only on explicit ticks."""
import copy
import ipaddress
import heapq
import json
import math
import re
import subprocess
import threading

import presence

MAX_BYTES = 4 * 1024 * 1024
MAX_LINE = 2048
MAX_LABELS = 128
LABEL_AGE = 600
MAX_MS = 86400000


def _number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value) and value >= 0
    except OverflowError:
        return False


def _milliseconds(text):
    # Fixed-token decimal grammar, bounded by the caller's per-line cap.
    if not text.endswith("ms"):
        return None
    parts = text[:-2].split(".")
    if len(parts) > 2 or not all(part and part.isascii() and part.isdigit() for part in parts):
        return None
    value = float(text[:-2])
    return value if _number(value) and value <= MAX_MS else None


def _ping_address(value):
    if not isinstance(value, str) or "%" in value:
        raise ValueError("invalid ping target")
    address = ipaddress.ip_address(value)
    if getattr(address, "scope_id", None) is not None:
        raise ValueError("invalid ping target")


def _counter(value):
    return value if type(value) is int and 0 <= value < 2 ** 63 else None


def _serve_fields(value, fields):
    return (isinstance(value, dict) and not set(value) - set(fields)
            and all(type(item) is fields[key] for key, item in value.items()))


def _funnel_known_on(config, depth=0):
    # A real, recognised AllowFunnel true wins wherever it appears, even beside
    # parts of the Serve output that are not recognised. Only a real bool True
    # counts, so nothing unrecognised can read as on or off through this.
    if not isinstance(config, dict) or depth > 8:
        return False
    flags, foreground = config.get("AllowFunnel"), config.get("Foreground")
    if isinstance(flags, dict) and any(value is True for value in flags.values()):
        return True
    return isinstance(foreground, dict) and any(
        _funnel_known_on(child, depth + 1) for child in foreground.values())


def _funnel_off(config):
    state = _funnel_state(config)
    return False if state is None and _funnel_known_on(config) else state


def _funnel_state(config, depth=0):
    # Three states: True (recognised, Funnel off), False (recognised, Funnel
    # really on) and None (unrecognised shape). Recognise only this schema. A
    # future CLI field requires a fresh audit; in particular Services must
    # never silently bypass the Funnel check, so an unknown shape is never True.
    if (not isinstance(config, dict) or depth > 8
            or set(config) - {"TCP", "Web", "AllowFunnel", "Foreground"}):
        return None
    for key in config:
        if not isinstance(config[key], dict):
            return None
    tcp = config.get("TCP", {})
    for port, handler in tcp.items():
        if (not isinstance(port, str) or not port.isascii() or not port.isdigit()
                or len(port) > 5 or not 1 <= int(port) <= 65535
                or not _serve_fields(handler, {"HTTPS": bool, "HTTP": bool,
                                               "TCPForward": str, "TerminateTLS": str})):
            return None
    for endpoint, web in config.get("Web", {}).items():
        if (not isinstance(endpoint, str) or not isinstance(web, dict)
                or set(web) != {"Handlers"} or not isinstance(web["Handlers"], dict)):
            return None
        for path, handler in web["Handlers"].items():
            if (not isinstance(path, str) or not _serve_fields(handler,
                    {"Proxy": str, "Path": str, "Text": str})):
                return None
    flags = config.get("AllowFunnel", {})
    foreground = config.get("Foreground", {})
    if not all(isinstance(key, str) and type(value) is bool for key, value in flags.items()):
        return None
    if not all(isinstance(key, str) for key in foreground):
        return None
    states = [_funnel_state(child, depth + 1) for child in foreground.values()]
    if any(flags.values()) or any(state is False for state in states):
        return False
    return None if any(state is None for state in states) else True


def _names(machine):
    """Use the same explicit presence name, or existing machine/collector names."""
    explicit = presence.config_name(machine)
    if explicit:
        return {explicit}
    collector = machine.get("collector")
    values = [machine.get("id"), machine.get("host")]
    if isinstance(collector, dict):
        values.extend((collector.get("host_id"), collector.get("ssh")))
    return {value.lower() for value in values if isinstance(value, str)
            and value.lower() not in ("none", "local", "localhost")
            and re.fullmatch(r"[A-Za-z0-9-]{1,63}", value)}


class Feed:
    def __init__(self, machines, runner=None):
        self.machines = [(m["id"], _names(m)) for m in machines
                         if isinstance(m.get("id"), str) and re.fullmatch(r"[a-z0-9-]{1,32}", m["id"])]
        self.runner = presence.run_status if runner is None else runner
        self.binary = None
        self.due = {"status": 0, "netcheck": 0, "ping": 0, "serve": 0}
        self.labels = {}
        self.label_seen = {}
        self.label_active = set()
        self.label_now = 0
        self.counters = {}
        self.latencies = {}
        self.next_peer = 0
        self.netcheck = {"udp": None, "nat": "unknown", "relays": []}
        self.funnel_off = self.serve_only = False
        self.value = None
        self.lock = threading.Lock()
        self.tick_lock = threading.Lock()

    def snapshot(self):
        with self.lock:
            return copy.deepcopy(self.value)

    def _run(self, args, timeout=5):
        if args not in (["status", "--json"], ["netcheck", "--json"], ["netcheck"],
                        ["serve", "status", "--json"]):
            if args[:5] != ["ping", "-c", "1", "--timeout", "2s"] or len(args) != 6:
                raise ValueError("unapproved tailnet command")
            _ping_address(args[5])
        binaries = (self.binary,) if self.binary else presence.BINARIES
        for binary in binaries:
            try:
                raw = self.runner([binary] + args, timeout=timeout, max_bytes=MAX_BYTES)
            except FileNotFoundError:
                continue
            except presence.OutputLimit:
                raise ValueError("tailnet output limit") from None
            if not isinstance(raw, bytes) or len(raw) > MAX_BYTES:
                raise ValueError("tailnet output limit")
            self.binary = binary
            return raw
        self.binary = None
        raise FileNotFoundError()

    def _json(self, args):
        def finite(value):
            raise ValueError("non-finite tailnet value")
        def integer(value):
            if len(value.lstrip("-")) > 20:
                raise ValueError("tailnet integer limit")
            return int(value)
        def decimal(value):
            number = float(value)
            if not math.isfinite(number):
                finite(value)
            return number
        value = json.loads(self._run(args), parse_constant=finite, parse_int=integer, parse_float=decimal)
        if not isinstance(value, dict):
            raise ValueError("tailnet object required")
        return value

    def _prune_labels(self, now, matches):
        self.label_now = now
        published = {item["label"] for item in self.netcheck["relays"]}
        self.label_active = {peer.get("Relay") for _, peer in matches
                             if isinstance(peer.get("Relay"), str)}
        self.label_active.update(region for region, label in self.labels.items() if label in published)
        for region in list(self.labels):
            if region not in self.label_active and now - self.label_seen[region] >= LABEL_AGE:
                del self.labels[region]
                del self.label_seen[region]

    def _label(self, region):
        if not isinstance(region, str) or not region or len(region) > 128:
            return None
        if region not in self.labels:
            if len(self.labels) >= MAX_LABELS:
                unused = [key for key in self.labels if key not in self.label_active]
                if not unused:
                    return None
                oldest = min(unused, key=self.label_seen.get)
                del self.labels[oldest]
                del self.label_seen[oldest]
            used = set(self.labels.values())
            self.labels[region] = next("Relay " + str(index) for index in range(1, MAX_LABELS + 1)
                                       if "Relay " + str(index) not in used)
        self.label_seen[region] = self.label_now
        self.label_active.add(region)
        return self.labels[region]

    def _netcheck(self):
        result = {"udp": None, "nat": "unknown", "relays": []}
        try:
            data = self._json(["netcheck", "--json"])
            udp, mapping = data.get("UDP"), data.get("MappingVariesByDestIP")
            latencies = data.get("DERPLatency", {})
            latencies = [(name, ms / 1000000) for name, ms in latencies.items()
                         if isinstance(name, str) and 1 <= len(name) <= 128
                         and _number(ms) and ms <= MAX_MS * 1000000] if isinstance(latencies, dict) else []
        except subprocess.CalledProcessError:
            text = self._run(["netcheck"]).decode("utf-8", errors="replace")
            udp = mapping = None
            best = {}
            for line in text.splitlines():
                if len(line) > MAX_LINE:
                    continue
                line = line.strip().lstrip("*").strip()
                key, separator, value = line.partition(":")
                value = value.strip()
                if separator and key in ("UDP", "MappingVariesByDestIP") and value in ("true", "false"):
                    if key == "UDP":
                        udp = value == "true"
                    else:
                        mapping = value == "true"
                if not line.startswith("-") or not separator:
                    continue
                name = key[1:].strip()
                tokens = value.split()
                ms = _milliseconds(tokens[0]) if tokens else None
                if re.fullmatch(r"[A-Za-z0-9-]{1,128}", name) and ms is not None:
                    best[name] = min(best.get(name, ms), ms)
            latencies = best.items()
        result["udp"] = udp if type(udp) is bool else None
        result["nat"] = ("hard" if mapping else "easy") if type(mapping) is bool else "unknown"
        for name, ms in heapq.nsmallest(3, latencies, key=lambda row: row[1]):
            label = self._label(name)
            if label is not None and _number(ms):
                result["relays"].append({"label": label, "ms": ms})
        return result

    def _matches(self, status):
        peers = status.get("Peer")
        if not isinstance(peers, dict) or not all(isinstance(p, dict) for p in peers.values()):
            raise ValueError("invalid peers")
        peers = list(peers.values())
        if isinstance(status.get("Self"), dict):
            peers.append(status["Self"])
        candidates = []
        for machine, names in self.machines:
            matches = []
            for peer in peers:
                host, dns = peer.get("HostName"), peer.get("DNSName")
                peer_names = {host.lower()} if isinstance(host, str) else set()
                if isinstance(dns, str):
                    peer_names.add(dns.rstrip(".").split(".")[0].lower())
                if names & peer_names:
                    matches.append(peer)
            if len(matches) == 1:
                candidates.append((machine, matches[0]))
        # A peer cannot silently claim two configured machines.
        return [(machine, peer) for machine, peer in candidates
                if sum(other is peer for _, other in candidates) == 1]

    def _ping(self, matches, now):
        online = [(machine, peer) for machine, peer in matches if peer.get("Online") is True]
        if not online:
            return
        machine, peer = online[self.next_peer % len(online)]
        self.next_peer += 1
        addresses = peer.get("TailscaleIPs")
        for address in addresses if isinstance(addresses, list) else []:
            try:
                _ping_address(address)
            except ValueError:
                continue
            self.latencies.pop(machine, None)
            raw = self._run(["ping", "-c", "1", "--timeout", "2s", address], timeout=3)
            for line in reversed(raw.decode("utf-8", errors="replace").splitlines()):
                if len(line) > MAX_LINE or not line.startswith("pong from "):
                    continue
                path, separator, duration = line.rpartition(" in ")
                source, via, route = path.partition(" via ")
                if not separator or not via or not source[10:] or not route:
                    continue
                ms = _milliseconds(duration)
                if ms is not None:
                    self.latencies[machine] = (now, ms)
                    return
            return

    def _build(self, status, matches, now):
        rows, counters = [], {}
        for machine, peer in matches:
            online = peer.get("Online") is True
            direct = isinstance(peer.get("CurAddr"), str) and bool(peer["CurAddr"])
            relay = self._label(peer.get("Relay"))
            path = ("direct" if direct else "relay" if relay else "none") if online else "none"
            previous = self.counters.get(machine)
            rx, tx = _counter(peer.get("RxBytes")), _counter(peer.get("TxBytes"))
            counters[machine] = (now, rx, tx)
            def rate(index, value):
                if (not online or previous is None or value is None or previous[index] is None
                        or now <= previous[0] or value < previous[index]):
                    return 0
                return int((value - previous[index]) / (now - previous[0]))
            expiry = presence.last_seen(peer.get("KeyExpiry"), now + 36500 * 86400)
            version = peer.get("Version")
            version = version.split("-", 1)[0].split("+", 1)[0] if isinstance(version, str) else None
            if version is None or re.fullmatch(r"[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}", version) is None:
                version = None
            latency = self.latencies.get(machine)
            rows.append({"machine": machine, "online": online,
                "last_seen": presence.last_seen(peer.get("LastSeen"), now),
                "path": path, "relay": relay if path == "relay" else None,
                "ms": latency[1] if online and latency and 0 <= now - latency[0] <= 60 else None,
                "rx_bps": rate(1, rx), "tx_bps": rate(2, tx),
                "key_expiry_days": max(0, int((expiry - now) // 86400)) if expiry is not None else None,
                "version": version})
        self.counters = counters
        health = status.get("Health")
        # Only code-owned constants leave this boundary, never CLI text.
        warnings = []
        for text in health if isinstance(health, list) else []:
            label = "Tailscale health warning"
            if isinstance(text, str) and len(text) <= 120 and text.isascii() and text.isprintable():
                lowered = text.lower()
                for literal, constant in (("not logged in", "Tailscale not logged in"),
                        ("key expired", "Tailscale key expired"),
                        ("derp", "Tailscale relay warning"), ("relay", "Tailscale relay warning")):
                    if literal in lowered:
                        label = constant
                        break
            if label not in warnings:
                warnings.append(label)
            if len(warnings) == 4:
                break
        health = warnings
        return {"at": now, "funnel_off": self.funnel_off, "serve_tailnet_only": self.serve_only,
                "health": health, "netcheck": copy.deepcopy(self.netcheck), "peers": rows}

    def tick(self, now, stop=None):
        """Skip overlapping polls, keeping snapshot readers independent of CLI work."""
        if not self.tick_lock.acquire(blocking=False):
            return
        try:
            if stop is not None and stop.is_set():
                return
            try:
                self._tick(now, stop)
            finally:
                if stop is not None and stop.is_set():
                    # An abandoned poll must not seed the next run's safety
                    # flags, timers, rates or cached measurements.
                    self.due = dict.fromkeys(self.due, 0)
                    self.funnel_off = self.serve_only = False
                    self.counters = {}
                    self.latencies = {}
                    self.netcheck = {"udp": None, "nat": "unknown", "relays": []}
        finally:
            self.tick_lock.release()

    def _tick(self, now, stop):
        if now < self.due["status"]:
            return
        self.due["status"] = now + 5
        self.label_now = now
        try:
            status = self._json(["status", "--json"])
            matches = self._matches(status)
        except (OSError, subprocess.SubprocessError, ValueError, UnicodeError, RecursionError):
            with self.lock:
                if stop is None or not stop.is_set():
                    self.value = None
            self.counters = {}
            self.latencies = {}
            self.netcheck = {"udp": None, "nat": "unknown", "relays": []}
            self.funnel_off = self.serve_only = False
            self.due["serve"] = self.due["netcheck"] = 0
            self._prune_labels(now, [])
            return
        self._prune_labels(now, matches)
        if stop is not None and stop.is_set():
            return  # tick()'s finally resets the abandoned poll's state
        if now >= self.due["netcheck"]:
            self.due["netcheck"] = now + 300
            try:
                self.netcheck = self._netcheck()
            except (OSError, subprocess.SubprocessError, ValueError, UnicodeError, RecursionError):
                self.netcheck = {"udp": None, "nat": "unknown", "relays": []}
        if stop is not None and stop.is_set():
            return
        if now >= self.due["serve"]:
            self.due["serve"] = now + 60
            self.funnel_off = self.serve_only = None
            try:
                serve = self._json(["serve", "status", "--json"])
                self.funnel_off = self.serve_only = _funnel_off(serve)
            except (OSError, subprocess.SubprocessError, ValueError, UnicodeError, RecursionError):
                pass
        if stop is not None and stop.is_set():
            return
        if now >= self.due["ping"]:
            self.due["ping"] = now + 30
            try:
                self._ping(matches, now)
            except (OSError, subprocess.SubprocessError, ValueError, UnicodeError):
                pass
        value = self._build(status, matches, now)
        self._prune_labels(now, matches)
        with self.lock:
            if stop is None or not stop.is_set():
                self.value = value
