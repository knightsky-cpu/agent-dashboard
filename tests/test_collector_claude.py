"""Claude register tests use invented files and never spawn system readers."""
from contextlib import ExitStack, redirect_stderr
import errno
import io
import json
import os
import subprocess
import sys
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class ClaudeRegisterTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.sessions = self.home / "register"
        self.sessions.mkdir()
        self.clock = FakeClock()

    def register(self, filename="101.json", **overrides):
        data = dict(pid=101, sessionId="synthetic-a", procStart="start-a", kind="cli",
                    entrypoint="terminal", version="0.synthetic", name="lane-1", status="idle")
        data.update(overrides)
        path = self.sessions / filename
        path.write_text(json.dumps(data))
        return path

    def events(self):
        return [json.loads(line) for path in sorted((self.home / "spool").glob("seg-*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def adapter(self):
        self.assertTrue(hasattr(self.collector, "ClaudeRegister"), "Claude register adapter is not implemented")
        return self.collector.ClaudeRegister(self.sessions, mono=self.clock.mono,
                                             start_key=lambda pid: "start-a")

    def poll(self, adapter, writer):
        adapter.poll(writer, self.clock.wall())

    def test_lifecycle_updates_only_name_or_status_and_end_has_latest_full_set(self):
        path = self.register()
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.assertEqual(len(self.events()), 1)
        self.register(status="busy")
        self.poll(adapter, writer)
        self.register(status="busy", name="lane-2")
        self.poll(adapter, writer)
        self.register(status="busy", name="lane-2", entrypoint="editor", version="1.synthetic")
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "session.update", "session.update"])
        latest = dict(harness="claude", session_id="synthetic-a", pid=101, proc_start="start-a",
                      kind="cli", entrypoint="editor", version="1.synthetic", name="lane-2", status="busy")
        self.assertEqual(writer.state["claude"], {"101:synthetic-a": latest})
        path.unlink()
        self.poll(adapter, writer)
        self.assertEqual(self.events()[-1]["kind"], "session.end")
        self.assertEqual(self.events()[-1]["data"], latest)
        self.assertEqual(self.events()[-1]["source"],
                         {"adapter": "claude-register", "version": "1.synthetic"})
        self.assertEqual(writer.state["claude"], {})

    def test_long_source_version_is_omitted_for_every_lifecycle_event(self):
        version = "v" * 1000
        path = self.register(version=version)
        writer, adapter = self.spool(), self.adapter()
        self.poll(adapter, writer)
        self.register(version=version, status="busy")
        self.poll(adapter, writer)
        path.unlink()
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "session.update", "session.end"])
        for event in self.events():
            self.assertEqual(event["source"]["version"], "")
            self.assertEqual(event["data"]["version"], "")

    def test_changed_session_id_ends_old_before_starting_new_and_pids_are_distinct(self):
        self.register()
        self.register("202.json", pid=202)
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.register(sessionId="synthetic-b")
        self.poll(adapter, writer)
        events = self.events()
        self.assertEqual([event["kind"] for event in events],
                         ["session.start", "session.start", "session.end", "session.start"])
        self.assertEqual([event["data"]["session_id"] for event in events[-2:]],
                         ["synthetic-a", "synthetic-b"])
        self.assertEqual(set(writer.state["claude"]), {"101:synthetic-b", "202:synthetic-a"})

    def test_restart_uses_saved_state_and_emits_nothing_for_unchanged_files(self):
        self.register()
        writer = self.spool()
        self.poll(self.adapter(), writer)
        before = self.events()
        writer.close()
        reopened = self.spool()
        self.poll(self.adapter(), reopened)
        self.assertEqual(self.events(), before)
        self.assertEqual(json.loads((self.home / "state.json").read_text())["claude"],
                         reopened.state["claude"])

    def test_state_changes_before_each_emit_and_poll_always_saves(self):
        path = self.register()
        adapter, writer = self.adapter(), self.spool()
        emit = writer.emit

        def inspect(kind, data, *args, **kwargs):
            key = "%s:%s" % (data["pid"], data["session_id"])
            if kind == "session.end":
                self.assertNotIn(key, writer.state["claude"])
            else:
                self.assertEqual(writer.state["claude"][key], data)
            return emit(kind, data, *args, **kwargs)

        with patch.object(writer, "emit", side_effect=inspect):
            self.poll(adapter, writer)
            self.register(status="busy")
            self.poll(adapter, writer)
            path.unlink()
            self.poll(adapter, writer)
        with patch.object(writer, "save_state", wraps=writer.save_state) as save:
            self.poll(adapter, writer)
            self.assertEqual(save.call_count, 1)

    def test_state_stores_exactly_the_validated_emitted_values(self):
        self.register(sessionId="s" * 128, procStart="p" * 250, kind="k" * 250,
                      entrypoint="e" * 250, version="v" * 250, name="n" * 250, status="idle")
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        emitted = self.events()[0]["data"]
        self.assertEqual(writer.state["claude"], {"101:" + "s" * 128: emitted})
        saved = json.loads((self.home / "state.json").read_text())["claude"]
        self.assertEqual(saved, writer.state["claude"])
        for value in saved.values():
            for field in value.values():
                if isinstance(field, str):
                    self.assertLessEqual(len(field), 200)
        for key in ("proc_start", "kind", "entrypoint", "version", "name"):
            self.assertEqual(emitted[key], "")
        self.assertEqual(self.events()[0]["source"]["version"], "")
        writer.close()
        reopened = self.spool()
        self.poll(self.adapter(), reopened)
        self.assertEqual(len(self.events()), 1)

    def test_invalid_long_required_fields_are_not_truncated_into_session_identities(self):
        path = self.register(sessionId="s" * 200 + "a", name="n" * 200 + "a", status="t" * 200 + "a")
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        before = self.events()
        for field, value in (("sessionId", "s"), ("name", "n"), ("status", "t")):
            with self.subTest(field=field):
                data = dict(sessionId="s" * 200 + "a", name="n" * 200 + "a", status="t" * 200 + "a")
                data[field] = value * 200 + "b"
                self.register(**data)
                self.poll(adapter, writer)
                self.assertEqual(self.events(), before)
        self.register(sessionId="s" * 200 + "b", name="m" * 200, status="t" * 200 + "b")
        self.poll(adapter, writer)
        self.assertEqual(self.events(), before)
        self.assertEqual(self.events()[-1]["kind"], "adapter.unsupported")
        self.assertEqual(writer.state["claude"], {})
        path.unlink()
        self.poll(adapter, writer)
        self.assertEqual(self.events(), before)

    def test_optional_fields_default_to_empty_and_version_is_source_version(self):
        path = self.register()
        adapter, writer = self.adapter(), self.spool()
        for data in (dict(pid=101, sessionId="synthetic-a", status="idle"),
                     dict(pid=101, sessionId="synthetic-b", status="busy", procStart=1,
                          kind=[], entrypoint=None, version=False, name={})):
            path.write_text(json.dumps(data))
            self.poll(adapter, writer)
            event = self.events()[-1]
            self.assertEqual(event["data"], dict(harness="claude", session_id=data["sessionId"],
                             pid=101, status=data["status"], proc_start="", kind="",
                             entrypoint="", version="", name=""))
            self.assertEqual(event["source"], {"adapter": "claude-register", "version": ""})

    def test_bad_required_fields_emit_fixed_reason_once_per_filename(self):
        adapter, writer = self.adapter(), self.spool()
        cases = [{}, [], dict(pid=True, sessionId="synthetic-a", status="idle"),
                 dict(pid="101", sessionId="synthetic-a", status="idle"),
                 dict(pid=101, sessionId=1, status="idle"),
                 dict(pid=101, sessionId="synthetic-a", status=None)]
        for index, data in enumerate(cases):
            (self.sessions / ("%s.json" % index)).write_text(json.dumps(data))
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.assertEqual(len(self.events()), len(cases))
        for event in self.events():
            self.assertEqual(event["kind"], "adapter.unsupported")
            self.assertEqual(event["data"], {"adapter": "claude-register",
                             "reason": "missing or mistyped field"})
            self.assertEqual(event["source"], {"adapter": "claude-register", "version": ""})
        self.assertEqual(writer.state["claude"], {})
        self.register("0.json")
        self.poll(adapter, writer)
        self.assertEqual(self.events()[-1]["kind"], "session.start")

    def test_bad_file_never_blocks_valid_file_lifecycle_in_same_poll(self):
        writer = self.spool()
        cases = [("empty", b""), ("torn", b'{"pid":'),
                 ("utf8", b"\xff"), ("nested", b"[" * 2000 + b"]" * 2000),
                 ("integer", b'{"pid":' + b"9" * 5000 + b"}"),
                 ("permission", b"{}"), ("loop", b"{}"),
                 ("stat", b"{}"), ("read", b"{}")]
        for label, raw in cases:
            with self.subTest(case=label):
                bad = self.sessions / "001.json"
                bad.write_bytes(raw)
                good = self.register()
                adapter = self.adapter()
                before = len(self.events())
                original_open = os.open
                original_loads = json.loads
                bad_inode = bad.stat().st_ino

                def open_file(path, *args, **kwargs):
                    if str(path) == str(bad) and label in ("permission", "loop"):
                        code = errno.EACCES if label == "permission" else errno.ELOOP
                        raise OSError(code, "private-error-sentinel")
                    return original_open(path, *args, **kwargs)

                def parse(data, *args, **kwargs):
                    # Inject the recursion failure even on parsers with iterative decoding.
                    if label == "nested" and data == raw:
                        raise RecursionError("private-nesting-sentinel")
                    # Python 3.9 has no integer digit limit; inject the newer parser's error.
                    if label == "integer" and data == raw and not hasattr(sys, "get_int_max_str_digits"):
                        raise ValueError("private-integer-sentinel")
                    return original_loads(data, *args, **kwargs)

                with ExitStack() as stack:
                    err = stack.enter_context(redirect_stderr(io.StringIO()))
                    stack.enter_context(patch.object(os, "open", side_effect=open_file))
                    stack.enter_context(patch.object(json, "loads", side_effect=parse))
                    if label == "stat":
                        fstat = os.fstat

                        def stat_file(descriptor):
                            info = fstat(descriptor)
                            if info.st_ino == bad_inode:
                                raise OSError("private-stat-sentinel")
                            return info

                        stack.enter_context(patch.object(os, "fstat", side_effect=stat_file))
                    if label == "read":
                        fdopen = os.fdopen

                        def read_file(descriptor, *args, **kwargs):
                            stream = fdopen(descriptor, *args, **kwargs)
                            def unreadable(*args):
                                raise OSError("private-read-sentinel")
                            if os.fstat(descriptor).st_ino == bad_inode:
                                stream.read = unreadable
                            return stream

                        stack.enter_context(patch.object(os, "fdopen", side_effect=read_file))
                    self.poll(adapter, writer)
                    self.poll(adapter, writer)
                    self.register(status="busy")
                    self.poll(adapter, writer)
                    good.unlink()
                    self.poll(adapter, writer)
                events = self.events()[before:]
                self.assertEqual([event["kind"] for event in events],
                                 ["adapter.unsupported", "session.start", "session.update", "session.end"])
                self.assertEqual(events[0]["data"], {"adapter": "claude-register",
                                 "reason": "missing or mistyped field"})
                self.assertEqual(err.getvalue(), "")
                self.assertNotIn("private-", json.dumps(events) + (self.home / "state.json").read_text())
                bad.unlink()

    def test_only_matching_regular_files_up_to_64k_are_read(self):
        self.register()
        for filename in ("x.json", "12345678901.json", "-1.json", "1.json\n", "1.JSON"):
            self.register(filename, pid=202)
        (self.sessions / "303.json").mkdir()
        os.symlink(self.sessions / "101.json", self.sessions / "404.json")
        os.mkfifo(self.sessions / "505.json")
        oversized = self.register("606.json", pid=606)
        oversized.write_bytes(oversized.read_bytes() + b" " * 65536)
        boundary = self.register("1234567890.json", pid=707)
        raw = boundary.read_bytes()
        boundary.write_bytes(raw + b" " * (65536 - len(raw)))
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.assertEqual([event["data"]["pid"] for event in self.events()], [101, 707])
        self.assertEqual(set(writer.state["claude"]), {"101:synthetic-a", "707:synthetic-a"})

    def test_bad_valid_bad_reports_again_after_recovery(self):
        path = self.register(status=None)
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.register()
        self.poll(adapter, writer)
        path.write_text("{}")
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["adapter.unsupported", "session.start", "adapter.unsupported", "session.end"])

    def test_unchanged_bad_file_reports_once_more_after_restart(self):
        self.register(status=None)
        writer, adapter = self.spool(), self.adapter()
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        writer.close()
        reopened, adapter = self.spool(), self.adapter()
        self.poll(adapter, reopened)
        self.poll(adapter, reopened)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["adapter.unsupported", "adapter.unsupported"])

    def test_missing_directory_is_idle_without_creating_it(self):
        self.sessions.rmdir()
        writer = self.spool()
        self.poll(self.adapter(), writer)
        self.assertEqual(self.events(), [])
        self.assertFalse(self.sessions.exists())

    def test_leak_allowlist_with_every_register_field(self):
        self.register(nameSince="synthetic-name-time", nameSource="synthetic-name-source",
                      statusUpdatedAt="synthetic-status-time", startedAt="synthetic-start-time",
                      updatedAt="synthetic-update-time", cwd="private-cwd-sentinel",
                      messagingSocketPath="private-socket-sentinel", bridgeSessionId="private-bridge-sentinel",
                      hostSessionId="private-host-sentinel", peerFeatures=["private-peer-sentinel"],
                      peerProtocol="synthetic-protocol", pidDomain="synthetic-domain",
                      asksForConvertedSkills=True)
        err = io.StringIO()
        with redirect_stderr(err):
            writer = self.spool()
            self.poll(self.adapter(), writer)
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(set(self.events()[0]["data"]),
                         {"harness", "session_id", "pid", "proc_start", "kind", "entrypoint", "version", "name", "status"})
        serialized = json.dumps(self.events()) + err.getvalue() + (self.home / "state.json").read_text()
        for sentinel in ("private-cwd-sentinel", "private-socket-sentinel", "private-bridge-sentinel",
                         "private-host-sentinel", "private-peer-sentinel", "synthetic-name-time",
                         "synthetic-name-source", "synthetic-status-time", "synthetic-start-time",
                         "synthetic-update-time", "synthetic-protocol", "synthetic-domain"):
            self.assertNotIn(sentinel, serialized)

    def test_poll_failure_is_sanitized_then_adapter_sampler_and_heartbeat_continue(self):
        self.register()
        self.config(sample_interval=3, adapter_interval=2)
        adapter = self.adapter()
        poll = adapter.poll
        attempts = []

        def flaky(spool, now):
            attempts.append(self.clock.mono())
            if len(attempts) == 1:
                raise RuntimeError("private-error-sentinel")
            poll(spool, now)

        err = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(redirect_stderr(err))
            stack.enter_context(patch.object(adapter, "poll", side_effect=flaky))
            stack.enter_context(patch.object(self.collector, "ClaudeRegister", return_value=adapter))
            self.assertEqual(self.run_loop(max_loops=21), 0)
        self.assertEqual(attempts, [50.0 + n for n in range(0, 31, 2)])
        self.assertEqual(err.getvalue(), "claude-register RuntimeError\n")
        events = self.events()
        self.assertEqual([event["ts"] for event in events if event["kind"] == "host.sample"],
                         [1000.0 + n for n in range(0, 31, 3)])
        self.assertEqual([event["ts"] for event in events if event["kind"] == "session.start"], [1002.0])
        self.assertEqual([event["ts"] for event in events if event["kind"] == "heartbeat"], [1030.0])
        self.assertNotIn("private-error-sentinel", json.dumps(events) + err.getvalue())

    def run_loop(self, **overrides):
        options = dict(home=self.home, probe_mod=fake_probe(), darwin=False,
                       claude_dir=self.sessions, codex_root=self.home / "rollouts",
                       boot_id_value="boot-alpha", start_key=lambda pid: "start-a",
                       start_value=lambda key: None, clock=self.clock.wall,
                       mono=self.clock.mono, sleep=self.clock.sleep,
                       max_loops=2, install_signals=False)
        options.update(overrides)
        return self.collector.run(**options)

    def test_two_loop_run_polls_register_and_emits_session_start(self):
        self.register()
        self.assertEqual(self.run_loop(), 0)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["collector.start", "host.sample", "session.start"])
        event = self.events()[-1]
        self.assertEqual(event["data"], dict(harness="claude", session_id="synthetic-a", pid=101,
                         proc_start="start-a", kind="cli", entrypoint="terminal",
                         version="0.synthetic", name="lane-1", status="idle"))
        self.assertEqual(event["source"], {"adapter": "claude-register", "version": "0.synthetic"})
        self.assertEqual((event["ts"], event["mono"]), (1000.0, 50.0))
        self.assertEqual(self.clock.sleeps, [2.0])

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])

    def test_c3b_file_recovery_under_subprocess_guards(self):
        with ExitStack() as stack:
            runners = [stack.enter_context(patch.object(subprocess, name,
                       side_effect=AssertionError("no subprocess"))) for name in ("run", "Popen")]
            self.register(status=None)
            adapter, writer = self.adapter(), self.spool()
            self.poll(adapter, writer)
            self.register()
            self.poll(adapter, writer)
            self.assertEqual([event["kind"] for event in self.events()],
                             ["adapter.unsupported", "session.start"])
            for runner in runners:
                runner.assert_not_called()


if __name__ == "__main__":
    unittest.main()
