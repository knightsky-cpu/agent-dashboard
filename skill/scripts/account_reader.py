"""Opt-in per-machine account worker. Only the collector writes the spool."""
import importlib.util
import json
import os
from pathlib import Path
import random
import selectors
import signal
import subprocess
import threading
import time


_spec = importlib.util.spec_from_file_location("account_parsers", Path(__file__).resolve().with_name("accounts_feed.py"))
af = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(af)

CODEX_ARGV = ("codex", "app-server")
CODEX_TIMEOUT = 15
CODEX_MESSAGES = (
    {"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "lab-collector", "version": "1"}}},
    {"method": "initialized"},
    {"id": 2, "method": "account/rateLimits/read", "params": None},
)


def parse_codex_limits(raw):
    """Keep validated limit windows and a one-way account fingerprint only."""
    meters = []
    fingerprint = None
    try:
        result = json.loads(raw)["result"]
        ident = result.get("accountId")
        if isinstance(ident, str) and ident.strip():
            fingerprint = af.account_fingerprint("codex", ident.strip())
        limits = result["rateLimits"]
        for label in ("primary", "secondary"):
            window = limits.get(label)
            if not isinstance(window, dict):
                continue
            minutes, used = window.get("windowDurationMins"), window.get("usedPercent")
            if not (type(minutes) is int and 1 <= minutes <= 525600
                    and type(used) is int and 0 <= used <= 100):
                continue
            meter = dict(group="codex", label=label, window=minutes, used_percent=used)
            reset = window.get("resetsAt")
            if type(reset) is int and 1 <= reset <= 100000000000:
                meter["resets_at"] = reset
            meters.append(meter)
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        pass
    result = dict(status="ok" if meters else "unsupported", meters=meters)
    if fingerprint is not None:
        result["fingerprint"] = fingerprint
    return result


class CommandRunner(af.CommandRunner):
    """Collector-facing runner with shared bounded execution and identity tracking."""

    def __call__(self, argv, timeout, cwd):
        if not isinstance(argv, (tuple, list)) or tuple(argv) != CODEX_ARGV:
            return super().__call__(argv, timeout, cwd)
        if self.closed.is_set():
            return None, b""
        # Reserve the final five seconds of the whole-job budget for group
        # termination. Do not reap the leader before the final group signal:
        # its unreaped pid reserves the group id even if descendants outlive it.
        deadline = time.monotonic() + min(timeout, CODEX_TIMEOUT)
        read_deadline = deadline - min(5, min(timeout, CODEX_TIMEOUT) / 3)
        executable = af.resolve_command("codex")
        if executable is None:
            return 127, b""
        process = None
        try:
            cwd = Path(cwd)
            cwd.mkdir(mode=0o700, parents=True, exist_ok=True)
            cwd.chmod(0o700)
            environment = dict(af.command_environment(), LAB_ROLE="account-reader")
            execution = af._command_execution(executable, argv, environment)
            if execution is None:
                return 127, b""
            executable, child_argv = execution
            process = subprocess.Popen(child_argv, executable=executable, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, shell=False, cwd=cwd,
                env=environment, start_new_session=True)
            with self.lock:
                self.active[process.pid] = process
                self.pids[process.pid] = self.start_key(process.pid)
                if len(self.pids) > 4096:
                    del self.pids[next(iter(self.pids))]
            if self.closed.is_set():
                return None, b""
            # Fixed, small writes only: no response can request another method.
            for message in CODEX_MESSAGES:
                process.stdin.write(json.dumps(message).encode("ascii") + b"\n")
            process.stdin.flush()
            pending, count, total = bytearray(), 0, 0
            with selectors.DefaultSelector() as ready:
                ready.register(process.stdout, selectors.EVENT_READ)
                while count < 64:
                    remaining = read_deadline - time.monotonic()
                    if remaining <= 0 or not ready.select(remaining):
                        return None, b""
                    chunk = os.read(process.stdout.fileno(), min(65536, af.OUTPUT_CAP - total))
                    if not chunk:
                        return 1, b""
                    total += len(chunk)
                    pending.extend(chunk)
                    while b"\n" in pending and count < 64:
                        line, _, tail = pending.partition(b"\n")
                        pending = bytearray(tail)
                        count += 1
                        try:
                            value = json.loads(line)
                        except (ValueError, RecursionError):
                            continue
                        if not isinstance(value, dict) or type(value.get("id")) is not int or value["id"] != 2:
                            continue
                        if "error" in value:
                            return 1, b""
                        return 0, json.dumps(parse_codex_limits(line)).encode("ascii")
                    if total >= af.OUTPUT_CAP:
                        return 1, b""
            return 1, b""
        except FileNotFoundError:
            return 127, b""
        except OSError:
            return 1, b""
        finally:
            if process is not None:
                try:
                    process.stdin.close()
                except OSError:
                    pass
                try:
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                    except (ProcessLookupError, PermissionError):
                        pass
                    self.closed.wait(max(0, min(5, deadline - time.monotonic())))
                    self._kill_group(process)
                    process.wait(timeout=1)
                finally:
                    process.stdout.close()
                    with self.lock:
                        self.active.pop(process.pid, None)


class Reader:
    """One worker, three fixed jobs, two coalesced completion slots.

    Deadlines use monotonic time and are set after completion with 0..30s
    jitter. read_at is the oldest component success used in the reading.
    Independent identity/usage polls are always explicitly uncertain; masks
    never establish identity. Nothing raw is cached or queued.
    """
    def __init__(self, cwd, runner=None, clock=time.time, mono=time.monotonic,
                 enabled=False, jitter=random.random, start_key=lambda pid: None,
                 codex_limits_enabled=False):
        self.cwd, self.clock, self.mono = Path(cwd), clock, mono
        self.enabled = enabled is True
        self.jitter = jitter
        self.runner = runner if runner is not None else CommandRunner(start_key)
        self.jobs = (("claude_account", af.CLAUDE_ACCOUNT_ARGV, af.ACCOUNT_EVERY, af.parse_claude_account),
                     ("claude_usage", af.CLAUDE_USAGE_ARGV, af.USAGE_EVERY, af.parse_claude_usage),
                     ("agy_usage", af.AGY_USAGE_ARGV, af.USAGE_EVERY, af.parse_agy_reading))
        if codex_limits_enabled is True:
            self.jobs += (("codex_limits", CODEX_ARGV, af.USAGE_EVERY, None),)
        self.due = {name: mono() + self._jitter() for name, _, _, _ in self.jobs}
        self.cache = {}
        self.usage_blocked = False
        self.pending = {}
        self.lock = threading.Lock()
        self.stop = None
        self.thread = None
        self.seen_sessions = {}
        self.trigger_pending = set()
        self.last_read = {}

    def _jitter(self):
        return 30 * max(0, min(1, self.jitter()))

    def ignored(self, pid):
        return isinstance(self.runner, af.CommandRunner) and self.runner.ignored(pid)

    def _job(self, name, argv, parse):
        error, result = None, None
        try:
            code, out = self.runner(list(argv), CODEX_TIMEOUT if name == "codex_limits" else af.RUN_TIMEOUT,
                                    cwd=self.cwd / name)
            if code is None:
                error = "timeout"
            elif not isinstance(out, bytes) or len(out) > af.OUTPUT_CAP:
                error = "too_large"
            elif name == "claude_account":
                parsed = parse(out)
                account = parsed.get("account", {})
                if code == 1 and account.get("logged_in") is False:
                    result = {"state": "signed_out"}
                elif code == 0 and account.get("logged_in") is True:
                    result = dict(state="signed_in", email_masked=account["email"])
                    if "fingerprint" in account:
                        result["fingerprint"] = account["fingerprint"]
                    for plan in (account.get("plan_tier"), account.get("plan")):
                        if plan in af.ACCOUNT_PLANS:
                            result["plan"] = plan
                            break
                else:
                    error = "missing" if code == 127 else "exit" if code else "unsupported"
            elif code != 0:
                error = "missing" if code == 127 else "exit"
            else:
                parsed = json.loads(out) if name == "codex_limits" else parse(out)
                if parsed.get("status") != "ok":
                    error = "unsupported"
                else:
                    result = parsed if name == "codex_limits" else af.account_command_meters(name.split("_")[0], parsed["meters"])
        except (TimeoutError, subprocess.TimeoutExpired):
            error = "timeout"
        except ValueError:
            error = "unsupported"
        except Exception:
            error = "runner"
        now = self.clock()
        old = self.cache.get(name, {})
        self.cache[name] = dict(good=result if error is None else old.get("good"),
                               read_at=now if error is None else old.get("read_at"),
                               attempt_at=now, error=error)
        if name == "claude_account" and error is None:
            self.usage_blocked = result["state"] == "signed_out"
        if name == "claude_account" and (error or result["state"] == "signed_out"):
            # A changed/unreadable identity cannot own a previous usage cache.
            self.cache.pop("claude_usage", None)

    def _reading(self, provider):
        if provider == "codex":
            usage = self.cache.get("codex_limits", {})
            good = usage.get("good") or {}
            account = {"state": "unknown"}
            if not usage.get("error") and "fingerprint" in good:
                account["fingerprint"] = good["fingerprint"]
            result = dict(provider="codex", source="command", account=account,
                          meters=[] if usage.get("error") else good.get("meters", []),
                          read_at=None if usage.get("error") else usage.get("read_at"),
                          attempt_at=usage.get("attempt_at", 0))
            if usage.get("error"):
                result["error"] = usage["error"]
            return af.clean_account_reading(result)
        usage = self.cache.get(provider + "_usage", {})
        auth = self.cache.get("claude_account", {}) if provider == "claude" else {}
        account = auth.get("good") or {"state": "unknown"}
        error = auth.get("error") or usage.get("error")
        if error:
            account = {"state": "unknown"}
        meters = usage.get("good") or []
        if account["state"] == "signed_out":
            meters = []
        elif account["state"] == "signed_in" and meters and not error:
            error = "identity_unverified"
        attempt = max(part.get("attempt_at", 0) for part in (auth, usage))
        # A wall-clock step back makes future-dated cached observations unusable.
        # Keep the failure, without inventing an observation or completion time.
        if usage.get("read_at", 0) is not None and usage.get("read_at", 0) > attempt:
            meters = []
        if auth.get("read_at", 0) is not None and auth.get("read_at", 0) > attempt:
            account = {"state": "unknown"}
        included = []
        if account["state"] == "signed_in":
            included.append(auth)
        if meters:
            included.append(usage)
        times = [part["read_at"] for part in included if part.get("read_at") is not None]
        result = dict(provider=provider, source="command", account=account, meters=meters,
                      read_at=min(times) if times else None, attempt_at=attempt)
        if error:
            result["error"] = error
        return af.clean_account_reading(result)

    def observe(self, kind, data, adapter):
        """Schedule only; called on the spool writer, never run a command here."""
        if not self.enabled:
            return
        harness, session = data.get("harness"), data.get("session_id")
        if harness not in ("claude", "agy", "codex") or not isinstance(session, str) or not session:
            return
        if kind != "session.start" and not (adapter == harness + "-hook"
                and kind in ("turn.start", "turn.end", "turn.stop", "tool.start", "tool.end")):
            return
        with self.lock:
            key = (harness, session)
            if key in self.seen_sessions:
                return
            self.seen_sessions[key] = None
            if len(self.seen_sessions) > 4096:
                del self.seen_sessions[next(iter(self.seen_sessions))]
            # Session observations never trigger the opt-in Codex command.
            if harness != "codex":
                self.trigger_pending.add(harness)

    def request_refresh(self):
        if self.enabled:
            with self.lock:
                self.trigger_pending.update(name.split("_")[0] for name, _, _, _ in self.jobs)

    def step(self, now):
        if not self.enabled:
            return
        changed = set()
        with self.lock:
            triggered = [harness for harness in self.trigger_pending
                         if now >= self.last_read.get(harness, -60) + 60]
            for harness in triggered:
                self.trigger_pending.remove(harness)
        for name in self.due:
            if name.split("_")[0] in triggered:
                self.due[name] = min(self.due[name], now)
        for name, argv, every, parse in self.jobs:
            if self.stop is not None and self.stop.is_set():
                break
            if name == "claude_usage" and self.usage_blocked:
                continue
            if now < self.due[name]:
                continue
            self._job(name, argv, parse)
            # Fake-clock steps may supply a later now than the injected clock.
            self.due[name] = max(now, self.mono()) + every + self._jitter()
            changed.add(name.split("_")[0])
        for provider in sorted(changed, reverse=True):
            self.last_read[provider] = max(now, self.mono())
            result = self._reading(provider)
            with self.lock:
                self.pending[provider] = result

    def drain(self):
        with self.lock:
            result = list(self.pending.values())
            self.pending.clear()
            return result

    def run(self, stop):
        self.stop = stop
        while not stop.is_set():
            try:
                self.step(self.mono())
            except Exception:
                pass
            stop.wait(1)

    def close(self):
        if self.stop is not None:
            self.stop.set()
        if isinstance(self.runner, af.CommandRunner):
            self.runner.close()
        if self.thread is not None:
            self.thread.join(timeout=2)

    def start(self, stop):
        self.stop = stop
        if not self.enabled:
            return None
        thread = threading.Thread(target=self.run, args=(stop,), name="account-reader", daemon=True)
        self.thread = thread
        thread.start()
        return thread
