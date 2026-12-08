"""Bounded, address-free tailnet telemetry; commands run only on explicit ticks."""
import copy
import ipaddress
import json
import math
import re
import subprocess
import threading

import presence
from lab_address import _address_free

MAX_BYTES = 4 * 1024 * 1024


def _number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value) and value >= 0
    except OverflowError:
        return False


def _counter(value):
    return value if type(value) is int and 0 <= value < 2 ** 63 else None


def _funnel_off(config, depth=0):
    if not isinstance(config, dict) or depth > 8:
        return False
    flags = config.get("AllowFunnel", {})
    foreground = config.get("Foreground", {})
    return (isinstance(flags, dict) and all(type(v) is bool and not v for v in flags.values())
            and isinstance(foreground, dict)
            and all(_funnel_off(child, depth + 1) for child in foreground.values()))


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
            and value not in ("none", "local", "localhost")
            and re.fullmatch(r"[A-Za-z0-9-]{1,63}", value)}


class Feed:
    def __init__(self, machines, runner=None):
        self.machines = [(m["id"], _names(m)) for m in machines
                         if isinstance(m.get("id"), str) and re.fullmatch(r"[a-z0-9-]{1,32}", m["id"])]
        self.runner = presence.run_status if runner is None else runner
        self.binary = None
        self.due = {"status": 0, "netcheck": 0, "ping": 0, "serve": 0}
        self.labels = {}
        self.counters = {}
        self.latencies = {}
        self.next_peer = 0
        self.netcheck = {"udp": None, "nat": "unknown", "relays": []}
        self.funnel_off = self.serve_only = False
        self.value = None
        self.lock = threading.Lock()

    def snapshot(self):
        with self.lock:
            return copy.deepcopy(self.value)

    def _run(self, args, timeout=5):
        if args not in (["status", "--json"], ["netcheck", "--json"], ["netcheck"],
                        ["serve", "status", "--json"]):
            if args[:5] != ["ping", "-c", "1", "--timeout", "2s"] or len(args) != 6:
                raise ValueError("unapproved tailnet command")
            ipaddress.ip_address(args[5])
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
        value = json.loads(self._run(args), parse_constant=finite)
        if not isinstance(value, dict):
            raise ValueError("tailnet object required")
        return value

    def _label(self, region):
        if not isinstance(region, str) or not region or len(region) > 128:
            return None
        if region not in self.labels:
            self.labels[region] = "Relay " + str(len(self.labels) + 1)
        return self.labels[region]

    def _netcheck(self):
        result = {"udp": None, "nat": "unknown", "relays": []}
        try:
            data = self._json(["netcheck", "--json"])
            udp, mapping = data.get("UDP"), data.get("MappingVariesByDestIP")
            latencies = data.get("DERPLatency", {})
            latencies = [(name, ms / 1000000) for name, ms in latencies.items()
                         if isinstance(name, str) and 1 <= len(name) <= 128
                         and _number(ms)] if isinstance(latencies, dict) else []
        except subprocess.CalledProcessError:
            text = self._run(["netcheck"]).decode("utf-8", errors="replace")
            udp_match = re.search(r"\bUDP:\s*(true|false)\b", text)
            mapping_match = re.search(r"\bMappingVariesByDestIP:\s*(true|false)\b", text)
            udp = udp_match[1] == "true" if udp_match else None
            mapping = mapping_match[1] == "true" if mapping_match else None
            latencies = [(name, float(ms)) for name, ms in re.findall(
                r"(?m)^\s*-\s*([A-Za-z0-9-]{1,128}):\s*([0-9]+(?:\.[0-9]+)?)ms\b", text)]
        result["udp"] = udp if type(udp) is bool else None
        result["nat"] = ("hard" if mapping else "easy") if type(mapping) is bool else "unknown"
        result["relays"] = [{"label": self._label(name), "ms": ms}
                            for name, ms in sorted(latencies, key=lambda row: row[1])[:3]
                            if _number(ms)]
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
                if not isinstance(address, str):
                    continue
                ipaddress.ip_address(address)
            except ValueError:
                continue
            self.latencies.pop(machine, None)
            raw = self._run(["ping", "-c", "1", "--timeout", "2s", address], timeout=3)
            for line in reversed(raw.decode("utf-8", errors="replace").splitlines()):
                match = re.fullmatch(r"pong from .+ via (.+) in ([0-9]+(?:\.[0-9]+)?)ms", line)
                if match:
                    ms = float(match[2])
                    if _number(ms):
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
            if (not isinstance(version, str) or len(version) > 16 or
                    re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?", version) is None
                    or not _address_free(version)):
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
        health = health[:8] if isinstance(health, list) else []
        health = [text if isinstance(text, str) and len(text) <= 120 and text.isascii() and
                  all(c.isprintable() for c in text) and _address_free(text) and
                  not re.search(r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", text) else "health warning"
                  for text in health]
        return {"at": now, "funnel_off": self.funnel_off, "serve_tailnet_only": self.serve_only,
                "health": health, "netcheck": copy.deepcopy(self.netcheck), "peers": rows}

    def tick(self, now):
        """One bounded, sequential poll from the hub loop; independent due times."""
        if now < self.due["status"]:
            return
        self.due["status"] = now + 5
        try:
            status = self._json(["status", "--json"])
            matches = self._matches(status)
        except (OSError, subprocess.SubprocessError, ValueError, UnicodeError, RecursionError):
            with self.lock:
                self.value = None
            self.counters = {}
            self.latencies = {}
            return
        if now >= self.due["netcheck"]:
            self.due["netcheck"] = now + 300
            try:
                self.netcheck = self._netcheck()
            except (OSError, subprocess.SubprocessError, ValueError, UnicodeError, RecursionError):
                self.netcheck = {"udp": None, "nat": "unknown", "relays": []}
        if now >= self.due["serve"]:
            self.due["serve"] = now + 60
            self.funnel_off = self.serve_only = False
            try:
                serve = self._json(["serve", "status", "--json"])
                self.funnel_off = self.serve_only = _funnel_off(serve)
            except (OSError, subprocess.SubprocessError, ValueError, UnicodeError, RecursionError):
                pass
        if now >= self.due["ping"]:
            self.due["ping"] = now + 30
            try:
                self._ping(matches, now)
            except (OSError, subprocess.SubprocessError, ValueError, UnicodeError):
                pass
        value = self._build(status, matches, now)
        with self.lock:
            self.value = value
