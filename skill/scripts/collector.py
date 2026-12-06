#!/usr/bin/env python3
"""Local event spool and read-only pull protocol. Real readers are injected."""
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import time


DEFAULT_CONFIG = {"sample_interval": 15, "adapter_interval": 2,
                  "max_segment_bytes": 20971520, "max_segments": 5}
DATA_KEYS = {
    "collector.start": {"version", "python", "os"},
    "heartbeat": set(),
    "host.sample": {"ok", "cores", "load", "mem_total", "mem_used", "mem_used_pct", "mem_note", "procs", "sys"},
    "proc.start": {"pid", "start", "tool", "label"},
    "proc.exit": {"pid", "start", "tool", "label"},
    "session.start": {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"},
    "session.update": {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"},
    "session.end": {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"},
    "turn.start": {"harness", "session_id", "turn_id"},
    "turn.end": {"harness", "session_id", "turn_id", "duration_ms"},
    "token.usage": {"harness", "session_id", "total_tokens", "input_tokens", "output_tokens", "context_window", "rate_limits"},
    "compaction": {"harness", "session_id", "window_number"},
    "adapter.unsupported": {"adapter", "reason"},
}


def _cap_strings(value):
    if isinstance(value, str):
        return value[:200]
    if isinstance(value, dict):
        return {_cap_strings(key): _cap_strings(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_cap_strings(item) for item in value]
    return value


def _depth(value):
    if isinstance(value, dict):
        return 1 + max((_depth(item) for item in value.values()), default=0)
    if isinstance(value, list):
        return 1 + max((_depth(item) for item in value), default=0)
    return 0


def _clean_data(kind, data):
    keys = DATA_KEYS[kind]
    if kind.startswith("session.") and data.get("harness") == "codex":
        keys = {"harness", "session_id", "version"}
    cleaned = {key: value for key, value in data.items() if key in keys}
    if kind == "token.usage" and "rate_limits" in cleaned:
        limits = cleaned["rate_limits"]
        cleaned["rate_limits"] = {
            name: {key: value for key, value in part.items()
                   if key in {"used_percent", "window_minutes", "resets_at"}}
            for name, part in limits.items()
            if name in {"primary", "secondary"} and isinstance(part, dict)
        } if isinstance(limits, dict) else {}
    cleaned = _cap_strings(cleaned)
    if kind == "host.sample":
        if _depth(cleaned) > 6 or len(_json_line(cleaned).rstrip("\n").encode("utf-8")) > 65536:
            raise ValueError("sample limit exceeded")
    return cleaned


def _json_line(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n"


def _reject_constant(value):
    raise ValueError("non-finite number")


def _load_json(path):
    with open(path, "rb") as stream:
        return json.load(stream, parse_constant=_reject_constant)


def _segments(folder):
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return []
    found = []
    for name in names:
        match = re.fullmatch(r"seg-([0-9]{12,})\.jsonl", name)
        if match:
            found.append((int(match[1]), Path(folder) / name))
    return sorted(found)


def _events(stream):
    for line in stream:
        if not line.endswith(b"\n"):
            continue
        try:
            event = json.loads(line, parse_constant=_reject_constant)
        except (ValueError, UnicodeError):
            continue
        if isinstance(event, dict) and type(event.get("host_seq")) is int:
            yield event


class Spool:
    def __init__(self, home, boot_id_value):
        self.home = Path(home)
        self.folder = self.home / "spool"
        self._lock = None
        for folder in (self.home, self.folder):
            os.makedirs(folder, exist_ok=True)
            os.chmod(folder, 0o700)
        self._lock = os.open(self.home / "lock", os.O_RDWR | os.O_CREAT, 0o600)
        try:
            try:
                fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("already running") from None
            self.config = dict(DEFAULT_CONFIG, **_load_json(self.home / "config.json"))
            host_id = self.config.get("host_id")
            if not isinstance(host_id, str) or re.fullmatch(r"[a-z0-9-]{1,32}", host_id) is None:
                raise ValueError("invalid host_id")
            state_path = self.home / "state.json"
            try:
                self.state = _load_json(state_path)
            except FileNotFoundError:
                self.state = {"epoch": secrets.token_hex(16), "boot_id": "", "host_seq": 0,
                              "claude": {}, "codex": {}, "procs": {}}
                for _, path in _segments(self.folder):
                    path.unlink()
            except (OSError, ValueError, UnicodeError):
                raise RuntimeError("state unreadable") from None
            segments = _segments(self.folder)
            if segments:
                with open(segments[-1][1], "r+b") as stream:
                    content = stream.read()
                    stream.truncate(content.rfind(b"\n") + 1)
            for _, path in segments:
                with open(path, "rb") as stream:
                    for event in _events(stream):
                        self.state["host_seq"] = max(self.state["host_seq"], event["host_seq"])
            self.state["boot_id"] = boot_id_value
            self.save_state()
        except BaseException:
            self.close()
            raise

    def save_state(self):
        with tempfile.TemporaryDirectory(prefix=".state-", dir=self.home) as directory:
            path = Path(directory) / "state.json"
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(_json_line(self.state).encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, self.home / "state.json")

    def emit(self, kind, data, now, mono, provenance="observed", adapter="collector", version="1"):
        if kind not in DATA_KEYS:
            raise ValueError("invalid collector kind")
        sequence = self.state["host_seq"] + 1
        event = {"v": 1, "kind": kind, "host_id": self.config["host_id"],
                 "epoch": self.state["epoch"], "boot_id": self.state["boot_id"],
                 "host_seq": sequence, "ts": float(round(now, 3)), "mono": float(round(mono, 3)),
                 "provenance": provenance, "source": {"adapter": adapter, "version": version},
                 "data": _clean_data(kind, data)}
        line = _json_line(event).encode("utf-8")
        if len(line) > 262144:
            raise ValueError("event line too long")
        self.state["host_seq"] = sequence
        self.save_state()
        segments = _segments(self.folder)
        path = segments[-1][1] if segments else None
        if path is None or path.stat().st_size + len(line) > self.config["max_segment_bytes"]:
            path = self.folder / ("seg-%012d.jsonl" % sequence)
        descriptor = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        before = os.fstat(descriptor).st_size
        try:
            try:
                remaining = memoryview(line)
                while remaining:
                    written = os.write(descriptor, remaining)
                    if written == 0:
                        raise OSError("short write")
                    remaining = remaining[written:]
            except BaseException:
                os.ftruncate(descriptor, before)
                raise
        finally:
            os.close(descriptor)
        segments = _segments(self.folder)
        for _, old_path in segments[:-self.config["max_segments"]]:
            old_path.unlink()

    def close(self):
        if self._lock is not None:
            os.close(self._lock)
            self._lock = None


def read_command(text, home, out, err, now):
    request = re.fullmatch(r"read (0|[1-9][0-9]{0,17})( [1-9][0-9]{0,4})?", text)
    if request is None or (request[2] is not None and int(request[2]) > 20000):
        err.write("refused\n")
        return 2
    since = int(request[1])
    maximum = int(request[2]) if request[2] is not None else 5000
    home = Path(home)
    try:
        config = _load_json(home / "config.json")
        state = _load_json(home / "state.json")
        if not isinstance(config, dict) or not isinstance(state, dict):
            raise ValueError("invalid metadata")
        host = config["host_id"]
        epoch, boot, reserved = state["epoch"], state["boot_id"], state["host_seq"]
        if (not isinstance(host, str) or re.fullmatch(r"[a-z0-9-]{1,32}", host) is None
                or not isinstance(epoch, str) or re.fullmatch(r"[0-9a-f]{32}", epoch) is None
                or not isinstance(boot, str) or len(boot) > 64
                or type(reserved) is not int or reserved < 0):
            raise ValueError("invalid metadata")
    except (OSError, ValueError, UnicodeError, KeyError):
        err.write("not initialized\n")
        return 3
    segments = _segments(home / "spool")
    last = reserved
    if segments:
        try:
            with open(segments[-1][1], "rb") as stream:
                for event in _events(stream):
                    if event.get("epoch") == epoch:
                        last = event["host_seq"]
        except FileNotFoundError:
            pass
    header = {"v": 1, "host_id": host, "epoch": epoch, "boot_id": boot,
              "first_seq": segments[0][0] if segments else last + 1,
              "last_seq": last, "now": float(round(now, 3))}
    out.write(_json_line(header))
    start = 0
    for index, (first, _) in enumerate(segments):
        if first <= since + 1:
            start = index
        else:
            break
    count = 0
    for _, path in segments[start:]:
        try:
            with open(path, "rb") as stream:
                for event in _events(stream):
                    if event.get("epoch") != epoch or not since < event["host_seq"] <= last:
                        continue
                    out.write(_json_line(event))
                    count += 1
                    if count >= maximum:
                        return 0
        except FileNotFoundError:
            continue
    return 0


def main(argv, environ):
    if len(argv) < 2 or argv[1] != "read":
        return 2
    home = environ.get("LAB_COLLECTOR_HOME")
    if home is None:
        home = os.path.expanduser("~/.lab-collector")
    request = environ.get("SSH_ORIGINAL_COMMAND", " ".join(argv[1:]))
    return read_command(request, home, sys.stdout, sys.stderr, time.time())


def boot_id(darwin, read_file, run_cmd):
    try:
        if darwin:
            return run_cmd(["sysctl", "-n", "kern.bootsessionuuid"]).strip()
        return read_file("/proc/sys/kernel/random/boot_id").strip()
    except OSError:
        return ""


if __name__ == "__main__":
    sys.exit(main(sys.argv, os.environ))
