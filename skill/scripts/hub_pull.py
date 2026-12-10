"""Bounded collector pulls and per-machine scheduling (Python 3.9)."""
import json
import os
import re
import selectors
import signal
import subprocess
import threading
import time

from hub_store import BadHeader, HOST_PATTERN, _parse_int, _reject_constant


ALIAS_PATTERN = r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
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
    """Read a bounded pipe; the child and its descendants share our owned group."""
    deadline = time.monotonic() + timeout
    process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, start_new_session=True)
    data = bytearray()
    capped = False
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
                    capped = True
                    break
        if not capped:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("pull timed out")
            try:
                process.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                raise TimeoutError("pull timed out") from None
    finally:
        # An unreaped leader reserves its pid/group id, even after it exits.
        # Never signal after wait() has released that id for reuse.
        try:
            if process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
        finally:
            try:
                process.wait(timeout=20)
            finally:
                process.stdout.close()
    return process.returncode, bytes(data), capped


def reply_lines(data, capped):
    """Yield one line at a time without copying the reply into a list."""
    start = 0
    while start < len(data):
        end = data.find(b"\n", start)
        if end < 0:
            if not capped:
                yield data[start:]
            return
        yield data[start:end]
        start = end + 1


class Puller:
    def __init__(self, store, machines, runner, interval=3, clock=None):
        self.store = store
        self.machines = list(machines)
        self.runner = runner
        self.tailnet = None
        self.tailnet_thread = None
        self.interval = interval
        self.clock = time.time if clock is None else clock
        self.last_housekeeping = self.clock()
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.refresh_pending = set()
        self.states = {m["host_id"]: {"failures": 0, "next_due": 0.0, "in_flight": False}
                       for m in self.machines}

    def request_refresh(self):
        """Attach one refresh word to the next read of every configured host."""
        with self.lock:
            self.refresh_pending.update(self.states)

    def _read(self, machine, now):
        host_id = machine["host_id"]
        since = self.store.last_seq(host_id)
        argv = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
                "-o", "ControlMaster=no", "-o", "ControlPath=none",
                "-o", "IdentitiesOnly=yes", "--", machine["ssh"], "read", str(since), "5000"]
        with self.lock:
            if host_id in self.refresh_pending:
                self.refresh_pending.remove(host_id)
                argv.append("refresh")
        try:
            code, data, capped = self.runner(argv, timeout=20)
        except TimeoutError:
            self.store.record_error(host_id, "timeout", self.clock())
            return False, False
        completed = self.clock()
        # A capped reply came from a killed group; its return code is immaterial.
        if not capped and code != 0:
            kind = {3: "not initialized", 2: "refused"}.get(code, "exit " + str(code))
            self.store.record_error(host_id, kind, completed)
            return False, False
        lines = reply_lines(data, capped)
        try:
            first = next(lines)
            if len(first) > 262144:
                raise ValueError("invalid header line")
            header = json.loads(first, parse_constant=_reject_constant, parse_int=_parse_int)
        except Exception:
            self.store.record_error(host_id, "bad header", completed)
            return False, False
        try:
            _, _, repull = self.store.ingest(host_id, header, lines, since, completed)
        except BadHeader:
            return False, False
        self.store.mark_ok(host_id, completed, now, completed, header["now"])
        return True, bool(repull or (capped and self.store.last_seq(host_id) > since))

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
            if repull:
                self.wake.set()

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

    def _tailnet_worker(self, stop):
        # Sequential CLI polls have their own timer. Feed.snapshot hands results
        # to HTTP readers under its lock; collector cadence never waits for CLI.
        while not stop.is_set():
            try:
                self.tailnet.tick(self.clock(), stop=stop)
            except Exception:
                pass
            stop.wait(0.5)

    def run(self, stop):
        # Each run owns a worker and stop event, even while an old poll exits.
        if self.tailnet is not None:
            self.tailnet_thread = threading.Thread(target=self._tailnet_worker, args=(stop,), daemon=True)
            self.tailnet_thread.start()
        while not stop.is_set():
            self.wake.clear()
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
            # Check stop at least twice a second, but wake immediately for backlog.
            self.wake.wait(min(0.5, delay))
