"""Bounded local phone presence; raw peer data never leaves this reader."""
import json
import os
import re
import selectors
import subprocess
import time
from datetime import datetime, timezone

BINARIES = ("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale")
MAX_BYTES = 4 * 1024 * 1024
OS_LABELS = {"ios": "iOS", "android": "Android", "macos": "macOS", "linux": "Linux", "windows": "Windows"}
RFC3339 = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])")


class OutputLimit(Exception):
    pass


def run_status(argv, timeout, max_bytes):
    """Read at most the cap plus one sentinel byte; bound both pipe and exit waits."""
    deadline = time.monotonic() + timeout
    process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL)
    try:
        output = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(argv, timeout)
                if not selector.select(remaining):
                    raise subprocess.TimeoutExpired(argv, timeout)
                chunk = os.read(process.stdout.fileno(), min(65536, max_bytes + 1 - len(output)))
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > max_bytes:
                    raise OutputLimit()
        code = process.wait(timeout=max(0, deadline - time.monotonic()))
        if code != 0:
            raise subprocess.CalledProcessError(code, argv)
        return bytes(output)
    finally:
        try:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=timeout)
        finally:
            process.stdout.close()


def eligible(machine):
    return "presence" in machine and machine.get("host") == "none" and "collector" not in machine


def _log(message):
    print(message, flush=True)


def warn_ignored(machines, log=_log):
    """Called once at startup; never include configuration or peer data."""
    for machine in machines:
        if "presence" not in machine:
            continue
        reason = "host must be none" if machine.get("host") != "none" else "collector must be absent" if "collector" in machine else None
        if reason:
            log("presence ignored: " + json.dumps(machine.get("id")) + ": " + reason)


def config_name(machine):
    config = machine.get("presence")
    name = config.get("tailscale") if isinstance(config, dict) else None
    return name if isinstance(name, str) and re.fullmatch(r"[a-z0-9-]{1,63}", name) else None


def last_seen(value, now):
    if not isinstance(value, str) or not RFC3339.fullmatch(value):
        return None
    try:
        # Python 3.9 accepts only 3 or 6 fraction digits; Go emits up to 9.
        value = re.sub(r"\.([0-9]+)(?=Z$|[+-][0-9]{2}:[0-9]{2}$)",
                       lambda match: "." + (match[1] + "000000")[:6], value)
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return stamp if 946684800 <= stamp <= now else None


def read_peers(runner, log):
    for binary in BINARIES:
        try:
            raw = runner([binary, "status", "--json"], timeout=5, max_bytes=MAX_BYTES)
        except FileNotFoundError:
            continue
        except subprocess.TimeoutExpired:
            log("presence failed: timeout")
            return None
        except OutputLimit:
            log("presence failed: output limit")
            return None
        except (OSError, subprocess.CalledProcessError):
            log("presence failed: run")
            return None
        if len(raw) > MAX_BYTES:
            log("presence failed: output limit")
            return None
        try:
            status = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            log("presence failed: json")
            return None
        peers = status.get("Peer") if isinstance(status, dict) else None
        if not isinstance(peers, dict) or not all(isinstance(p, dict) for p in peers.values()):
            log("presence failed: shape")
            return None
        return list(peers.values())
    log("presence failed: missing binary")
    return None


def payload(machines, now, runner=None, log=_log):
    phones = [m for m in machines if eligible(m)]
    peers = read_peers(run_status if runner is None else runner, log) if any(config_name(m) for m in phones) else None
    result = []
    for machine in machines:
        entry = {k: v for k, v in machine.items() if k not in ("collector", "presence")}
        if eligible(machine):
            entry.pop("host", None)
            entry.pop("agents", None)
            value = {"state": "unknown", "last_seen": None, "os": None, "checked": now}
            name = config_name(machine)
            matches = []
            for peer in peers or []:
                dns, host = peer.get("DNSName"), peer.get("HostName")
                if name is not None and ((isinstance(dns, str) and dns.rstrip(".").split(".")[0] == name)
                                         or (isinstance(host, str) and host.lower() == name)):
                    matches.append(peer)
            if len(matches) == 1:
                peer = matches[0]
                online, os_name = peer.get("Online"), peer.get("OS")
                value["state"] = ("online" if online else "offline") if isinstance(online, bool) else "unknown"
                value["last_seen"] = last_seen(peer.get("LastSeen"), now)
                value["os"] = OS_LABELS.get(os_name.lower(), "other") if isinstance(os_name, str) else None
            entry["presence"] = value
        result.append(entry)
    return result
