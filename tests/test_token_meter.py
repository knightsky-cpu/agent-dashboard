"""CX2: invented limits, private fake executables, and no real harness/network."""
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import signal
import selectors
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import Mock, patch

from tests.test_account_info import load, trusted_fixture_ancestors
from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe
from tests.test_collector_run import FakeClock


MESSAGES = [
    {"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "lab-collector", "version": "1"}}},
    {"method": "initialized"},
    {"id": 2, "method": "account/rateLimits/read", "params": None},
]
WINDOW = dict(usedPercent=23, windowDurationMins=300, resetsAt=2000000000)
METERS = [dict(group="codex", label="primary", window=300, used_percent=23, resets_at=2000000000)]


def reply(primary=None, secondary=None):
    return json.dumps(dict(id=2, result=dict(accountId="private-marker", credits="private-marker",
        rateLimits=dict(planType="private-marker", primary=primary, secondary=secondary)))).encode()


@isolated_registry
class CodexExchangeTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.ar = load("account_reader")
        self.stack.enter_context(patch.object(self.ar.af, "_local_start_key", return_value="fixture-start"))
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.stack.enter_context(patch.object(self.ar.af, "command_environment", return_value={"PATH": str(self.temp)}))
        self.stack.enter_context(patch.dict(os.environ, {"PATH": str(self.temp)}))
        self.command = self.temp / "codex"
        self.transcript = self.temp / "sent.json"
        resolve = self.ar.af.resolve_command
        def fake_resolution(name):
            self.assertEqual(name, "codex")
            return resolve(name) if self.command.exists() else None
        self.stack.enter_context(patch.object(self.ar.af, "resolve_command", side_effect=fake_resolution))
        self.children = []
        real_popen = subprocess.Popen
        def spawn(argv, **kwargs):
            self.assertIn(str(self.command), argv)
            self.assertEqual(kwargs["executable"], str(Path(sys.executable).resolve()))
            self.assertEqual(argv[-1], "app-server")
            self.assertFalse(kwargs["shell"])
            self.assertTrue(kwargs["start_new_session"])
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            self.assertEqual(kwargs["stdin"], subprocess.PIPE)
            self.assertEqual(kwargs["env"]["LAB_ROLE"], "account-reader")
            child = real_popen(argv, **kwargs)
            self.children.append(child)
            return child
        self.stack.enter_context(patch.object(subprocess, "Popen", side_effect=spawn))
        self.signals = []
        real_kill = os.killpg
        def clean_children():
            # Mutation checks must not strand even a deliberately broken runner.
            for child in self.children:
                if child.returncode is None:
                    try:
                        real_kill(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    child.wait(timeout=5)
                for stream in (child.stdin, child.stdout):
                    if stream is not None:
                        stream.close()
        self.addCleanup(clean_children)
        def kill(pid, sig):
            self.assertIn(pid, [child.pid for child in self.children])
            child = next(child for child in self.children if child.pid == pid)
            self.assertIsNone(child.returncode, "never signal a reaped group id")
            self.signals.append(sig)
            return real_kill(pid, sig)
        self.stack.enter_context(patch.object(os, "killpg", side_effect=kill))
        self.runner = self.ar.CommandRunner()
        self.addCleanup(self.runner.close)

    def fake(self, body, ignore_term=False):
        self.command.write_text("#!" + sys.executable + "\nimport sys,json,signal,time,os\n"
            + ("signal.signal(signal.SIGTERM, signal.SIG_IGN)\n" if ignore_term else "")
            + "messages=[json.loads(sys.stdin.readline()) for _ in range(3)]\n"
            + "with open(" + repr(str(self.transcript)) + ", 'w') as stream: json.dump(messages,stream)\n"
            + ("def terminated(sig,frame):\n"
               " extra=sys.stdin.read()\n"
               " with open(" + repr(str(self.transcript)) + ", 'w') as stream: json.dump(messages+[json.loads(line) for line in extra.splitlines()],stream)\n"
               " sys.exit(0)\n"
               "signal.signal(signal.SIGTERM,terminated)\n" if not ignore_term else "")
            + body + "\n")
        self.command.chmod(0o700)

    def run_job(self, budget=15):
        return self.runner(["codex", "app-server"], budget, self.temp / "job")

    def assert_closed(self):
        self.assertEqual(self.runner.active, {})
        for child in self.children:
            self.assertIsNotNone(child.returncode)
            self.assertTrue(child.stdin.closed)
            self.assertTrue(child.stdout.closed)

    def test_exact_exchange_reply_id_and_private_fields(self):
        self.fake("print(json.dumps({'id':1,'result':{}}), flush=True)\n"
                  "print(json.dumps({'method':'notice'}), flush=True)\n"
                  "print(" + repr(reply(WINDOW).decode()) + ", flush=True)\n"
                  "time.sleep(30)")
        code, out = self.run_job()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"status": "ok", "meters": METERS, "fingerprint": "8f4448a51e608de3"})
        self.assertEqual(json.loads(self.transcript.read_text()), MESSAGES)
        self.assertNotIn("private-marker", out.decode())
        self.assertIn(signal.SIGTERM, self.signals)
        self.assertTrue(self.runner.ignored(self.children[-1].pid))
        self.assert_closed()

    def test_missing_early_exit_and_error_reply(self):
        self.assertEqual(self.run_job(), (127, b""))
        for body in ("sys.exit(0)", "print(json.dumps({'id':2,'error':{'message':'private-marker'}}),flush=True)\ntime.sleep(30)"):
            with self.subTest(body=body):
                self.fake(body)
                self.assertEqual(self.run_job(), (1, b""))
                self.assertEqual(json.loads(self.transcript.read_text()), MESSAGES)
                self.assertIn(signal.SIGTERM, self.signals)
                self.assert_closed()

    def test_timeout_kills_group_within_budget(self):
        self.fake("time.sleep(30)", ignore_term=True)
        start = time.monotonic()
        self.assertEqual(self.run_job(budget=.3), (None, b""))
        self.assertLess(time.monotonic() - start, 1.5)
        self.assertEqual(self.signals, [signal.SIGTERM, signal.SIGKILL])
        self.assert_closed()

    def test_success_escalates_after_five_seconds_for_term_resistant_group(self):
        self.fake("print(" + repr(reply(WINDOW).decode()) + ",flush=True)\ntime.sleep(30)", ignore_term=True)
        start = time.monotonic()
        with patch.object(self.runner.closed, "wait", wraps=self.runner.closed.wait) as grace:
            self.assertEqual(self.run_job()[0], 0)
        elapsed = time.monotonic() - start
        self.assertGreaterEqual(elapsed, 4.9)
        self.assertLess(elapsed, 7)
        self.assertEqual(grace.call_args.args, (5,))
        self.assertEqual(self.signals, [signal.SIGTERM, signal.SIGKILL])
        self.assert_closed()

    def test_whole_job_budget_reserves_ten_seconds_to_read_and_five_to_kill(self):
        self.fake("time.sleep(30)", ignore_term=True)
        now, delays = [100], []
        def wait(seconds):
            delays.append(seconds)
            now[0] += seconds
            return []
        with patch.object(self.ar, "time", SimpleNamespace(monotonic=lambda: now[0])), \
                patch.object(selectors.DefaultSelector, "select", side_effect=wait), \
                patch.object(self.runner.closed, "wait", side_effect=wait):
            self.assertEqual(self.run_job(budget=60), (None, b""))
        self.assertEqual(delays, [10, 5])
        self.assertEqual(self.signals, [signal.SIGTERM, signal.SIGKILL])
        self.assert_closed()

    def test_line_cap_allows_reply_at_64_and_refuses_65(self):
        for count, expected in ((63, 0), (64, 1)):
            with self.subTest(count=count):
                self.fake("sys.stdout.write('{}\\n'*" + str(count) + ")\nprint("
                          + repr(reply(WINDOW).decode()) + ",flush=True)\ntime.sleep(30)")
                self.assertEqual(self.run_job()[0], expected)
                self.assert_closed()

    def test_byte_cap_including_unterminated_line_and_exact_boundary(self):
        raw = reply(WINDOW)
        for size, ending, expected in ((1048576, b'\n', 0), (1048577, b'\n', 1), (1048577, b'', 1)):
            with self.subTest(size=size, ending=ending):
                padding = size - len(raw) - len(ending)
                self.fake("sys.stdout.buffer.write(b' '*" + str(padding) + "+"
                          + repr(raw + ending) + ")\nsys.stdout.flush()\ntime.sleep(30)")
                self.assertEqual(self.run_job()[0], expected)
                self.assert_closed()

    def test_byte_cap_never_reads_more_than_one_mib(self):
        self.fake("sys.stdout.buffer.write(b'x'*1048577)\nsys.stdout.flush()\ntime.sleep(30)")
        received = []
        real_read = os.read
        def read(descriptor, size):
            chunk = real_read(descriptor, size)
            if self.children and descriptor == self.children[-1].stdout.fileno():
                received.append(len(chunk))
            return chunk
        with patch.object(os, "read", side_effect=read):
            self.assertEqual(self.run_job()[0],1)
        self.assertLessEqual(sum(received),1048576)
        self.assert_closed()

    def test_byte_cap_bounds_unaligned_stream_and_exact_unterminated_mib(self):
        for prefix, ending in ((b'{}\n', b'\n'), (b'', b'')):
            with self.subTest(prefix=prefix, ending=ending):
                raw = reply(WINDOW)
                size = 1048577 if prefix else 1048576
                stream_size = size
                padding = size - len(prefix) - len(raw) - len(ending)
                self.fake("sys.stdout.buffer.write(" + repr(prefix) + "+b' '*" + str(padding)
                          + "+" + repr(raw + ending) + ")\nsys.stdout.flush()\ntime.sleep(30)")
                received, requested = [], []
                real_read = os.read
                def read(descriptor, size):
                    if (self.children and not self.children[-1].stdout.closed
                            and descriptor == self.children[-1].stdout.fileno()):
                        requested.append(size)
                        # Preserve the short first read even if pipe buffering
                        # would otherwise realign the subsequent chunks.
                        wanted = min(size, 3) if prefix and not received else size
                        wanted = min(wanted, stream_size - sum(received))
                        chunk = b""
                        while len(chunk) < wanted:
                            part = real_read(descriptor, wanted - len(chunk))
                            if not part:
                                break
                            chunk += part
                        received.append(len(chunk))
                        return chunk
                    return real_read(descriptor, size)
                with patch.object(os, "read", side_effect=read):
                    self.assertEqual(self.run_job(budget=2), (1, b""))
                self.assertEqual(sum(received), 1048576)
                self.assertTrue(all(0 < size <= 65536 for size in requested))
                if prefix:
                    self.assertEqual(received[0], 3)
                    self.assertLess(requested[-1], 65536)
                self.assert_closed()

    def test_native_executable_is_the_resolved_target(self):
        # Refuse at the OS boundary so this synthetic native target is not run.
        self.command.write_bytes(Path(sys.executable).read_bytes())
        self.command.chmod(0o700)
        with patch.object(subprocess, "Popen", side_effect=FileNotFoundError()) as spawn:
            self.assertEqual(self.run_job(), (127, b""))
        self.assertEqual(spawn.call_count, 1)
        self.assertEqual(spawn.call_args.args[0], ["codex", "app-server"])
        self.assertEqual(spawn.call_args.kwargs["executable"], str(self.command))

    def test_disallowed_shebang_returns_missing_without_spawn(self):
        self.command.write_text("#!/usr/bin/env -S python3\n")
        self.command.chmod(0o700)
        with patch.object(subprocess, "Popen", side_effect=AssertionError("must not spawn")):
            self.assertEqual(self.run_job(), (127, b""))
        self.assertEqual(self.children, [])

    def test_closed_codex_runner_never_resolves_or_spawns(self):
        self.fake("time.sleep(30)")
        self.runner.close()
        with patch.object(self.ar.af, "resolve_command", side_effect=AssertionError("must not resolve")), \
                patch.object(subprocess, "Popen", side_effect=AssertionError("must not spawn")):
            self.assertEqual(self.run_job(), (None, b""))
        self.assertFalse((self.temp / "job").exists())

    def test_fifteen_second_whole_job_limit_cannot_be_extended_by_caller(self):
        self.fake("time.sleep(30)", ignore_term=True)
        start = time.monotonic()
        self.assertEqual(self.run_job(budget=60), (None, b""))
        self.assertLess(time.monotonic() - start, 16)
        self.assertEqual(self.signals, [signal.SIGTERM, signal.SIGKILL])
        self.assert_closed()

    def test_descendants_ended_even_when_leader_exits_before_cleanup(self):
        for mode in ("success", "error", "timeout"):
            with self.subTest(mode=mode):
                prefix = ("rd,wr=os.pipe()\nchild=os.fork()\nif child==0:\n"
                    " signal.signal(signal.SIGTERM,signal.SIG_IGN)\n os.write(wr,b'x')\n"
                    " os.close(wr)\n time.sleep(30)\n os._exit(0)\n"
                    "os.close(wr)\nos.read(rd,1)\n")
                if mode == "success":
                    prefix += "print(" + repr(reply(WINDOW).decode()) + ",flush=True)\n"
                elif mode == "error":
                    prefix += "print('{\"id\":2,\"error\":{}}',flush=True)\n"
                self.fake(prefix + "os._exit(0)")
                captured = []
                spawn = subprocess.Popen
                def capture(*args, **kwargs):
                    child = spawn(*args, **kwargs)
                    captured.append(os.dup(child.stdout.fileno()))
                    return child
                try:
                    with patch.object(subprocess, "Popen", side_effect=capture):
                        result = self.run_job(budget=.6 if mode == "timeout" else 15)
                    self.assertEqual(result[0], {"success":0,"error":1,"timeout":None}[mode])
                    with selectors.DefaultSelector() as ready:
                        ready.register(captured[-1],selectors.EVENT_READ)
                        self.assertTrue(ready.select(1), "descendant still holds the pipe")
                        self.assertEqual(os.read(captured[-1],1),b"")
                    self.assert_closed()
                finally:
                    for descriptor in captured:
                        os.close(descriptor)

    def test_only_fixed_app_server_argv_is_allowed(self):
        for argv in (["codex"], ["codex", "app-server", "--other"],
                     ["codex", "exec"], ["codex", "account/rateLimitResetCredit/consume"]):
            with self.subTest(argv=argv), self.assertRaises(ValueError):
                self.runner(argv, 15, self.temp)
        self.assertEqual(self.children, [])


@isolated_registry
class CodexReaderTests(unittest.TestCase):
    def setUp(self):
        self.ar = load("account_reader")
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.calls = []
        self.answer = (0, json.dumps({"status": "ok", "meters": METERS}).encode())

    def runner(self, argv, timeout, cwd):
        self.calls.append((tuple(argv), timeout))
        return self.answer if argv[0] == "codex" else (127, b"")

    def reader(self, **options):
        return self.ar.Reader(Path(self.temp.name) / "accounts", runner=self.runner, clock=lambda: 100,
                              mono=lambda: 0, jitter=lambda: 0, **options)

    def codex_calls(self):
        return [call for call in self.calls if call[0][0] == "codex"]

    def test_default_false_and_nonboolean_do_not_run_codex(self):
        for options in ({}, {"codex_limits_enabled": False}, {"codex_limits_enabled": "true"}):
            reader = self.reader(enabled=True, **options)
            reader.step(0)
            reader.request_refresh()
            reader.step(60)
            self.assertEqual(self.codex_calls(), [])
        reader = self.reader(enabled=False, codex_limits_enabled=True)
        reader.step(0)
        self.assertEqual(self.codex_calls(), [])

    def test_codex_reading_cadence_jitter_and_no_session_trigger(self):
        reader = self.reader(enabled=True, codex_limits_enabled=True)
        reader.step(0)
        result = next(row for row in reader.drain() if row["provider"] == "codex")
        self.assertEqual(result, dict(provider="codex", source="command", account={"state":"unknown"},
                                     meters=METERS, read_at=100, attempt_at=100))
        self.assertEqual(self.codex_calls(), [(("codex", "app-server"), 15)])
        reader.observe("session.start", {"harness":"codex", "session_id":"invented"}, "codex-hook")
        reader.step(60)
        reader.step(299.99)
        self.assertEqual(len(self.codex_calls()), 1)
        reader.step(300)
        self.assertEqual(len(self.codex_calls()), 2)
        jittered = self.reader(enabled=True, codex_limits_enabled=True)
        jittered.jitter = lambda: 1
        jittered.step(0)
        jittered.step(329)
        self.assertEqual(len(self.codex_calls()), 3)
        jittered.step(330)
        self.assertEqual(len(self.codex_calls()), 4)

    def test_errors_drop_previous_meters_and_read_time(self):
        for answer, error in (((127,b""),"missing"), ((None,b""),"timeout"),
                              ((1,b""),"exit"), ((0,b'{"status":"unsupported","meters":[]}'),"unsupported")):
            with self.subTest(error=error):
                reader = self.reader(enabled=True, codex_limits_enabled=True)
                self.answer = (0, json.dumps({"status":"ok", "meters":METERS}).encode())
                reader.step(0)
                reader.drain()
                self.answer = answer
                reader.step(300)
                result = next(row for row in reader.drain() if row["provider"] == "codex")
                self.assertEqual(result, dict(provider="codex", source="command", account={"state":"unknown"},
                                             meters=[], read_at=None, attempt_at=100, error=error))

    def test_refresh_is_coalesced_deferred_to_floor_and_consumed_once(self):
        reader = self.reader(enabled=True, codex_limits_enabled=True)
        reader.step(0)
        reader.request_refresh()
        reader.request_refresh()
        reader.step(59.999)
        self.assertEqual(len(self.calls), 4)
        reader.step(60)
        self.assertEqual(len(self.calls), 8)
        reader.step(61)
        self.assertEqual(len(self.calls), 8)
        reader.request_refresh()
        reader.step(119.999)
        self.assertEqual(len(self.calls), 8)
        reader.step(120)
        self.assertEqual(len(self.calls), 12)


@isolated_registry
class CodexParseTests(unittest.TestCase):
    def test_strict_windows_percentages_resets_and_private_fields(self):
        ar = load("account_reader")
        self.assertTrue(hasattr(ar, "parse_codex_limits"), "Codex window parser missing")
        self.assertEqual(ar.parse_codex_limits(reply(WINDOW)), {"status":"ok", "meters":METERS,
                                                               "fingerprint":"8f4448a51e608de3"})
        for key, values in (("windowDurationMins", (None, True, 0, -1, 525601, 1.5, "300")),
                            ("usedPercent", (None, True, -1, 101, 2.5, "23"))):
            for value in values:
                with self.subTest(key=key,value=value):
                    self.assertEqual(ar.parse_codex_limits(reply(dict(WINDOW, **{key:value}))),
                                     {"status":"unsupported", "meters":[], "fingerprint":"8f4448a51e608de3"})
        for value in (None, True, 0, -1, 100000000001, 1.5, "2000000000"):
            parsed = ar.parse_codex_limits(reply(dict(WINDOW, resetsAt=value)))
            self.assertEqual(parsed["meters"], [dict(group="codex", label="primary", window=300, used_percent=23)])
        for window, percent, reset in ((1,0,1),(525600,100,100000000000)):
            parsed = ar.parse_codex_limits(reply(None, dict(windowDurationMins=window, usedPercent=percent, resetsAt=reset)))
            self.assertEqual(parsed, {"status":"ok", "fingerprint":"8f4448a51e608de3", "meters":[dict(group="codex",label="secondary",
                window=window,used_percent=percent,resets_at=reset)]})
        for raw in (b'{}', b'[]', b'broken', b'{"id":2,"result":null}', b'{"id":2,"result":{"rateLimits":[]}}'):
            self.assertEqual(ar.parse_codex_limits(raw), {"status":"unsupported","meters":[]})


class RefreshCollectorTests(CollectorCase):
    def read(self, command):
        out, err = io.StringIO(), io.StringIO()
        code = self.collector.read_command(command, self.home, out, err, 100)
        return code, out.getvalue(), err.getvalue()

    def test_read_refresh_records_private_marker_and_preserves_reply(self):
        self.config()
        self.spool()
        marker = self.home / "refresh-request"
        plain = self.read("read 0")
        for command in ("read 0 refresh", "read 0 5000 refresh"):
            self.assertEqual(self.read(command), plain)
            self.assertTrue(marker.exists(), "accepted refresh must reach the worker")
            self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
            marker.chmod(0o666)
        self.assertEqual(self.read("read 0 1 refresh")[0], 0)
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)

    def test_extra_words_and_metacharacters_refused_without_side_effect(self):
        for command in ("read 0 other", "read 0 5 other", "read 0 refresh x", "read 0 5 refresh x",
                        "read 0 refresh refresh", "read 0 refresh 5", "read 0 5refresh", "read 0 refresh\n",
                        "read 0 20001 refresh", "read 0 0 refresh", "read 01 refresh", "read 0\trefresh",
                        "read 0  refresh", "read 0 refresh;", "read 0 Refresh", "read 0 5\nrefresh"):
            with self.subTest(command=command):
                self.assertEqual(self.read(command), (2, "", "refused\n"))
                self.assertFalse(self.home.exists())

    def test_refresh_touches_existing_marker_without_changing_its_contents(self):
        self.config()
        marker = self.home / "refresh-request"
        marker.write_bytes(b"invented")
        os.utime(marker, ns=(1000000000, 2000000000))
        plain = self.read("read 0")
        self.assertEqual(self.read("read 0 refresh"), plain)
        self.assertGreater(marker.stat().st_mtime_ns, 2000000000)
        self.assertEqual(marker.read_bytes(), b"invented")
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)

    def test_refresh_symlink_is_refused_without_touching_target(self):
        self.config()
        target = self.home / "untouched"
        target.write_bytes(b"invented")
        target.chmod(0o640)
        os.utime(target, ns=(1000000000, 2000000000))
        marker = self.home / "refresh-request"
        marker.symlink_to(target)
        before = target.stat()
        self.assertEqual(self.read("read 0 refresh"), (1, "", "read failed\n"))
        after = target.stat()
        self.assertEqual((after.st_mode, after.st_mtime_ns, after.st_atime_ns),
                         (before.st_mode, before.st_mtime_ns, before.st_atime_ns))
        self.assertEqual(target.read_bytes(), b"invented")
        self.assertTrue(marker.is_symlink())

    def test_refresh_marker_is_created_with_private_mode_at_open(self):
        self.config()
        real_open = os.open
        plain = self.read("read 0")
        with patch.object(os, "open", wraps=real_open) as opened:
            self.assertEqual(self.read("read 0 refresh"), plain)
        marker = self.home / "refresh-request"
        calls = [call for call in opened.call_args_list if call.args[0] == marker]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].args[2], 0o600)
        self.assertTrue(calls[0].args[1] & os.O_NOFOLLOW)
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)

    def test_refresh_skips_marker_for_missing_or_nondirectory_home(self):
        # Read must behave as the plain request even before installation.
        for is_file in (False, True):
            with self.subTest(is_file=is_file):
                if is_file:
                    self.home.write_text("invented")
                plain = self.read("read 0")
                with patch.object(os, "open", side_effect=AssertionError("no marker open")):
                    self.assertEqual(self.read("read 0 refresh"), plain)
                if is_file:
                    self.assertEqual(self.home.read_text(), "invented")

    def test_config_default_false_strict_boolean_and_codex_spool_name(self):
        self.config()
        writer = self.spool()
        self.assertIs(writer.config.get("codex_limits_enabled"), False)
        writer.close()
        self.assertEqual(self.collector._accounts_source_name("accounts-codex.jsonl"), "accounts-codex.jsonl")
        for value in ("true", 1, None):
            self.config(codex_limits_enabled=value)
            with self.assertRaises(ValueError):
                self.spool()

    def test_worker_consumes_marker_once_and_runs_only_enabled_jobs_at_floor(self):
        self.config()
        calls = []
        def runner(argv, timeout, cwd):
            calls.append(argv[0])
            return 127, b""
        reader = self.collector.ar.Reader(self.home / "accounts", runner=runner, enabled=True,
            codex_limits_enabled=True, clock=lambda:100, mono=lambda:0, jitter=lambda:0)
        reader.step(0)
        marker = self.home / "refresh-request"
        marker.touch()
        clock = FakeClock()
        with patch.object(self.collector.ar, "Reader", return_value=reader), \
                patch.object(reader,"start",return_value=None):
            self.assertEqual(self.collector.run(self.home,probe_mod=fake_probe(),darwin=False,
                claude_dir=self.home / "claude",codex_root=self.home / "codex",boot_id_value="boot-alpha",
                start_key=lambda pid:"250",start_value=lambda key:1002.5,
                clock=clock.wall,mono=clock.mono,sleep=clock.sleep,max_loops=1,install_signals=False),0)
        reader.step(59.99)
        self.assertFalse(marker.exists())
        self.assertEqual(calls, ["claude", "claude", "agy", "codex"])
        reader.step(60)
        reader.step(61)
        self.assertEqual(calls, ["claude", "claude", "agy", "codex"] * 2)
        self.assertEqual(len(calls), 8)

    def test_running_collector_consumes_request_with_disabled_worker(self):
        self.config()
        marker = self.home / "refresh-request"
        marker.touch()
        clock = FakeClock()
        self.assertEqual(self.collector.run(self.home,probe_mod=fake_probe(),darwin=False,
            claude_dir=self.home / "claude",codex_root=self.home / "codex",boot_id_value="boot-alpha",
            start_key=lambda pid:"250", start_value=lambda key:1002.5,
            clock=clock.wall,mono=clock.mono,sleep=clock.sleep,max_loops=1,install_signals=False),0)
        self.assertFalse(marker.exists(), "disabled worker must not leave a stale refresh request")

    def test_run_passes_codex_opt_in_to_worker_without_real_probe(self):
        self.config(accounts_enabled=True, codex_limits_enabled=True)
        clock = FakeClock()
        reader = Mock()
        reader.drain.return_value = []
        reader.ignored.return_value = False
        with patch.object(self.collector.ar, "Reader", return_value=reader) as factory:
            self.assertEqual(self.collector.run(self.home, probe_mod=fake_probe(), darwin=False,
                claude_dir=self.home / "claude", codex_root=self.home / "codex", boot_id_value="boot-alpha",
                start_key=lambda pid:"250", start_value=lambda key:1002.5,
                clock=clock.wall, mono=clock.mono, sleep=clock.sleep, max_loops=1, install_signals=False), 0)
        self.assertIs(factory.call_args.kwargs.get("codex_limits_enabled"), True)

    def test_run_keeps_codex_disabled_for_default_and_false_config(self):
        for options in ({}, {"codex_limits_enabled": False}):
            with self.subTest(options=options):
                self.config(accounts_enabled=True, **options)
                clock, calls, workers = FakeClock(), [], []
                real_reader = self.collector.ar.Reader
                def make_reader(*args, **kwargs):
                    self.assertIs(kwargs["codex_limits_enabled"], False)
                    def runner(argv, timeout, cwd):
                        calls.append(argv[0])
                        return 127, b""
                    worker = real_reader(*args, runner=runner, jitter=lambda:0, **kwargs)
                    workers.append(worker)
                    return worker
                def start(worker, stop):
                    worker.step(clock.mono())
                    worker.request_refresh()
                    worker.step(clock.mono() + 60)
                with patch.object(self.collector.ar, "Reader", side_effect=make_reader), \
                        patch.object(real_reader, "start", start):
                    self.assertEqual(self.collector.run(self.home, probe_mod=fake_probe(), darwin=False,
                        claude_dir=self.home / "claude", codex_root=self.home / "codex", boot_id_value="boot-alpha",
                        start_key=lambda pid:"250", start_value=lambda key:1002.5,
                        clock=clock.wall, mono=clock.mono, sleep=clock.sleep, max_loops=1, install_signals=False), 0)
                self.assertEqual(calls, ["claude", "claude", "agy"] * 2)
                self.assertEqual(len(workers), 1)

    def test_codex_command_spool_read_pull_store_snapshot_and_events(self):
        self.config()
        writer = self.spool()
        data = dict(provider="codex", source="command", account={"state":"unknown"},
                    meters=METERS, read_at=100, attempt_at=100)
        writer.emit("accounts.reading", data, 100, 50, adapter="account-reader")
        # Puller uses this fake transport only. No SSH executable is started.
        import hub_store
        import hub_pull
        store = hub_store.Store(self.home / "hub.sqlite")
        self.addCleanup(store.db.close)
        def transport(argv, timeout):
            result = self.read(" ".join(argv[argv.index("read"):]))
            return result[0], result[1].encode(), False
        machine = dict(id="alpha",host_id="alpha",ssh="alpha")
        puller = hub_pull.Puller(store, [machine], transport, clock=lambda:100)
        puller.pull_once(machine,100)
        self.assertEqual(store.snapshot(100,3)["hosts"]["alpha"]["accounts"]["codex"]["command"],data)
        self.assertEqual(store.events_since(0,10)[0]["data"],data)


@isolated_registry
class RefreshHubTests(unittest.TestCase):
    def test_puller_adds_refresh_once_per_machine_even_after_failure(self):
        import hub_pull
        store = Mock()
        store.last_seq.return_value = 0
        machines = [dict(id=name,host_id=name,ssh=name) for name in ("alpha","beta")]
        calls = []
        def transport(argv,timeout):
            calls.append(argv)
            return 2,b"",False
        puller = hub_pull.Puller(store,machines,transport,clock=lambda:100)
        self.assertTrue(hasattr(puller,"request_refresh"), "per-machine refresh support missing")
        puller.pull_once(machines[0],100)
        self.assertNotIn("refresh",calls[-1])
        puller.request_refresh()
        puller.request_refresh()
        for machine in machines:
            puller.pull_once(machine,100)
            self.assertEqual(calls[-1][-4:],["read","0","5000","refresh"])
            puller.pull_once(machine,100)
            self.assertEqual(calls[-1][-3:],["read","0","5000"])
        puller.request_refresh()
        puller.pull_once(machines[0],100)
        self.assertEqual(calls[-1][-1],"refresh")

    def test_feed_callback_only_for_accepted_refresh_at_sixty_second_boundary(self):
        af = load("accounts_feed")
        accepted, clock = [], [100]
        feed = af.Feed(lambda *args,**kwargs:(127,b""),lambda:clock[0],enabled=True,
                       on_refresh=lambda:accepted.append(clock[0]))
        for path, query, now, expected in (("/other","refresh=1",100,[]),
                ("/accounts.json","",100,[]), ("/accounts.json","refresh=10",100,[]),
                ("/accounts.json","refresh=1",100,[100]),
                ("/accounts.json","refresh=1",159.999,[100]),
                ("/accounts.json","refresh=1",160,[100,160])):
            clock[0] = now
            feed.route(path,query)
            self.assertEqual(accepted,expected)
        feed.enabled = False
        clock[0] = 220
        feed.route("/accounts.json","refresh=1")
        self.assertEqual(accepted,[100,160])

    def test_live_wires_accepted_refresh_after_existing_host_and_key_checks(self):
        import live
        accepted, clock = [], [100]
        puller = Mock()
        puller.request_refresh.side_effect = lambda:accepted.append(clock[0])
        server = Mock()
        def serve():
            live.STATE["hosts"] = {"alpha"}
            live.STATE["key"] = "invented-key"
            for host,key,now,expected in (("wrong","invented-key",100,[]),
                ("alpha","wrong",100,[]),("alpha","invented-key",100,[100]),
                ("alpha","invented-key",159.999,[100]),("alpha","invented-key",160,[100,160])):
                clock[0] = now
                handler = live.Handler.__new__(live.Handler)
                handler.path = "/accounts.json?refresh=1&k="+key
                handler.headers = {"Host":host}
                handler.wfile = io.BytesIO()
                handler.send_response = Mock()
                handler.send_error = Mock()
                handler.send_header = Mock()
                handler.end_headers = Mock()
                handler.do_GET()
                self.assertEqual(accepted,expected)
        server.serve_forever.side_effect = serve
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            stack.enter_context(patch.dict(live.STATE,hosts={"alpha"},key="invented-key",hub=(Mock(),puller)))
            stack.enter_context(patch.object(live.sys,"argv",["live.py",folder]))
            stack.enter_context(patch.object(live,"initialize_hub"))
            stack.enter_context(patch.object(live,"refresh"))
            stack.enter_context(patch.object(live.time,"time",side_effect=lambda:clock[0]))
            stack.enter_context(patch.object(live.accounts_feed.Feed,"start",return_value=None))
            stack.enter_context(patch.object(live.threading.Thread,"start"))
            stack.enter_context(patch.object(live,"QuietServer",return_value=server))
            stack.enter_context(patch.object(live.subprocess,"run",side_effect=AssertionError("no command")))
            stack.enter_context(patch.object(live.subprocess,"Popen",side_effect=AssertionError("no command")))
            # Startup state/key helpers are patched, so no real machine data is read.
            from contextlib import redirect_stdout
            with redirect_stdout(io.StringIO()):
                live.main()
