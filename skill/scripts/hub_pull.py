"""Bounded collector pulls and per-machine scheduling (Python 3.9)."""
import json
import os
import re
import selectors
import subprocess
import threading
import time

from hub_store import BadHeader, HOST_PATTERN, _parse_int, _reject_constant


ALIAS_PATTERN = r"[A-Za-z0-9._-]{1,64}"
MAX_REPLY_BYTES = 64 * 1024 * 1024


def select_machines(machines):
    """Return normalized pull targets and named, fixed-reason config skips."""
    selected, skipped, seen = [], [], set()
    for machine in machines:
        name = machine.get("id")
        collector = machine.get("collector")
        kind = None
        if not isinstance(collector, dict) or collector.get("enabled") is not True:
            kind = "disabled"
        else:
            alias = collector.get("ssh")
            host_id = collector.get("host_id", name)
            if not isinstance(alias, str) or re.fullmatch(ALIAS_PATTERN, alias) is None:
                kind = "bad alias"
            elif not isinstance(host_id, str) or re.fullmatch(HOST_PATTERN, host_id) is None:
                kind = "bad host_id"
            elif host_id in seen:
                kind = "duplicate host_id"
            else:
                seen.add(host_id)
                selected.append({"id": name, "host_id": host_id, "ssh": alias})
        if kind is not None:
            skipped.append({"id": name, "kind": kind})
    return selected, skipped


def ssh_runner(argv, timeout=20, max_bytes=MAX_REPLY_BYTES):
    """Read a bounded pipe, killing and reaping only the child we start."""
    deadline = time.monotonic() + timeout
    process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL)
    data = bytearray()
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise TimeoutError("pull timed out")
                chunk = os.read(process.stdout.fileno(), min(65536, max_bytes + 1 - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
                if len(data) > max_bytes:
                    process.kill()
                    return process.wait(timeout=20), bytes(data), True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("pull timed out")
        try:
            return process.wait(timeout=remaining), bytes(data), False
        except subprocess.TimeoutExpired:
            raise TimeoutError("pull timed out") from None
    finally:
        if process.poll() is None:
            process.kill()
        process.wait(timeout=20)
        process.stdout.close()


class Puller:
    def __init__(self, store, machines, runner, interval=3, clock=None):
        self.store = store
        self.machines = list(machines)
        self.runner = runner
        self.interval = interval
        self.clock = time.time if clock is None else clock
        self.last_housekeeping = self.clock()
        self.lock = threading.Lock()
        self.states = {m["host_id"]: {"failures": 0, "next_due": 0.0, "in_flight": False}
                       for m in self.machines}

    def _read(self, machine, now):
        host_id = machine["host_id"]
        host = self.store.snapshot(now, self.interval)["hosts"].get(host_id)
        since = host["last_seq"] if host is not None else 0
        argv = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
                "-o", "ControlMaster=no", "-o", "ControlPath=none",
                "-o", "IdentitiesOnly=yes", "--", machine["ssh"], "read", str(since), "5000"]
        try:
            code, data, capped = self.runner(argv, timeout=20)
        except TimeoutError:
            self.store.record_error(host_id, "timeout", self.clock())
            return False, False
        completed = self.clock()
        if capped:
            # The runner killed the child: its return code is immaterial.
            lines = data.split(b"\n")[:-1]
        elif code != 0:
            kind = {3: "not initialized", 2: "refused"}.get(code, "exit " + str(code))
            self.store.record_error(host_id, kind, completed)
            return False, False
        else:
            lines = data.splitlines()
        try:
            if not lines or len(lines[0]) > 262144:
                raise ValueError("invalid header line")
            header = json.loads(lines[0], parse_constant=_reject_constant, parse_int=_parse_int)
        except Exception:
            self.store.record_error(host_id, "bad header", completed)
            return False, False
        try:
            _, _, repull = self.store.ingest(host_id, header, lines[1:], since, completed)
        except BadHeader:
            return False, False
        self.store.mark_ok(host_id, completed, now, completed, header["now"])
        return True, bool(capped or repull)

    def pull_once(self, machine, now):
        """Return immediate re-pull status; failures are retained for scheduling."""
        ok, repull = False, False
        try:
            ok, repull = self._read(machine, now)
        except Exception:
            # Unexpected runner/storage failures also back off; never retain output.
            pass
        with self.lock:
            state = self.states[machine["host_id"]]
            state["failures"] = 0 if ok else state["failures"] + 1
        return repull

    def _delay(self, failures):
        if not failures:
            return self.interval
        return min(60, self.interval * 2 ** min(failures - 1, 5))

    def _worker(self, machine):
        repull = False
        try:
            repull = self.pull_once(machine, self.clock())
        except Exception:
            with self.lock:
                self.states[machine["host_id"]]["failures"] += 1
        finally:
            completed = self.clock()
            with self.lock:
                state = self.states[machine["host_id"]]
                state["next_due"] = completed + (0 if repull else self._delay(state["failures"]))
                state["in_flight"] = False

    def tick(self, now):
        threads = []
        with self.lock:
            for machine in self.machines:
                state = self.states[machine["host_id"]]
                if not state["in_flight"] and state["next_due"] <= now:
                    thread = threading.Thread(target=self._worker, args=(machine,), daemon=True)
                    state["thread"] = thread
                    state["in_flight"] = True
                    threads.append((machine["host_id"], thread))
        for host_id, thread in threads:
            try:
                thread.start()
            except Exception:
                completed = self.clock()
                with self.lock:
                    state = self.states[host_id]
                    state["failures"] += 1
                    state["next_due"] = completed + self._delay(state["failures"])
                    state["in_flight"] = False
        with self.lock:
            due = [state["next_due"] for state in self.states.values() if not state["in_flight"]]
        return max(0.5, min(due) - now if due else self.interval)

    def run(self, stop):
        while True:
            now = self.clock()
            try:
                delay = self.tick(now)
            except Exception:
                delay = max(0.5, self.interval)
            if now - self.last_housekeeping >= 600:
                self.last_housekeeping = now
                try:
                    self.store.rollup(now)
                    self.store.prune(now)
                except Exception:
                    pass
            if stop.wait(delay):
                return
