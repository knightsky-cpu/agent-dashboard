"""FC1b regressions: invented fixtures, patched probe readers, no account jobs."""
from contextlib import ExitStack
import fcntl
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import patch

from tests.test_account_info import load, trusted_fixture_ancestors
from tests.test_collector_spool import CollectorCase


@isolated_registry
class TrustReviewTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(os.path.realpath(self.stack.enter_context(tempfile.TemporaryDirectory())))
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.ar = load("account_reader")
        self.af = self.ar.af
        self.stack.enter_context(patch.object(self.af, "_local_start_key", return_value="fixture-start"))
        self.bin = self.temp / "bin"
        self.bin.mkdir(mode=0o700)
        self.stack.enter_context(patch.dict(os.environ, {
            "PATH": str(self.bin), "HOME": str(self.temp),
            "LAB_COLLECTOR_HOME": str(self.temp / "collector")}, clear=True))

    def executable(self, name, contents, mode=0o700):
        path = self.bin / name
        path.write_bytes(contents)
        path.chmod(mode)
        return path

    def test_f1_trailing_path_and_symlink_directory_keep_trusted_helpers(self):
        self.executable("claude", b"#!/usr/bin/env node\nprintf trusted")
        (self.bin / "node").symlink_to("/bin/sh")
        link = self.temp / "linkbin"
        for target in (str(self.bin) + "/", "bin/"):
            link.symlink_to(target)
            for path in (str(self.bin) + "/", str(link), str(link) + "/"):
                with self.subTest(target=target, path=path), patch.dict(os.environ, PATH=path):
                    self.assertEqual(self.af.resolve_command("claude"), str(self.bin / "claude"))
                    self.assertEqual(self.af.command_environment()["PATH"], str(self.bin))
                    for runner in (self.af.subprocess_runner, self.ar.CommandRunner()):
                        self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"),
                                         (0, b"trusted"))
            link.unlink()
        self.bin.chmod(0o777)
        with patch.dict(os.environ, PATH=str(self.bin) + "/"):
            self.assertEqual(self.af.command_environment()["PATH"], "")

    def test_f2_env_multicall_alias_checks_selected_interpreter(self):
        # A copied native fixture stands in for a multicall binary.
        self.executable("multicall", Path(sys.executable).read_bytes())
        (self.bin / "env").symlink_to("multicall")
        node = self.executable("node", Path(sys.executable).read_bytes(), 0o777)
        for args in ("node", "-S node --fixture"):
            script = self.executable("claude", ("#!" + str(self.bin / "env") + " " + args + "\n").encode())
            with self.subTest(args=args):
                self.assertFalse(self.af._command_execution(str(script), self.af.CLAUDE_ACCOUNT_ARGV, self.af.command_environment()))
                for runner in (self.af.subprocess_runner, self.ar.CommandRunner()):
                    with patch.object(subprocess, "Popen", side_effect=AssertionError("unsafe interpreter spawned")):
                        self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (127, b""))
                node.chmod(0o700)
                self.assertEqual(bool(self.af._command_execution(str(script), self.af.CLAUDE_ACCOUNT_ARGV, self.af.command_environment())), args == "node")
                node.chmod(0o777)

    def test_f19_injected_shared_runner_still_excludes_own_processes(self):
        runner = self.af.CommandRunner(start_key=lambda pid: "fixture-start")
        runner.pids[4242] = "fixture-start"
        reader = self.ar.Reader(self.temp, runner=runner)
        self.assertTrue(reader.ignored(4242))
        self.assertFalse(reader.ignored(4343))
        self.assertFalse(self.ar.Reader(self.temp, runner=lambda *args: None).ignored(4242))


class ObserverReviewTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.observer = load("statusline_observer")

    def invoke(self, percent, now):
        payload = json.dumps(dict(rate_limits={"five_hour": dict(used_percentage=percent)})).encode()
        self.assertEqual(self.observer.main("claude", io.BytesIO(payload),
                         {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: now), 0)

    def percentages(self):
        path = self.home / "inbox/accounts-claude.jsonl"
        return [json.loads(row)["data"]["meters"][0]["used_percent"] for row in path.read_bytes().splitlines()]

    def test_f3_changed_reading_survives_held_fingerprint_lock(self):
        self.invoke(10, 100)
        with (self.home / "accounts-claude.last").open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.invoke(85, 101)
        self.assertEqual(self.percentages(), [10, 85])
        self.invoke(10, 102)
        self.assertEqual(self.percentages(), [10, 85, 10])

    def test_f3_slow_append_holds_fingerprint_lock_per_fc1d(self):
        self.invoke(10, 100)
        append = self.observer._append
        def check_locked(*args):
            with (self.home / "accounts-claude.last").open("rb") as lock:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return append(*args)
        with patch.object(self.observer, "_append", side_effect=check_locked):
            self.invoke(85, 101)
        self.assertEqual(self.percentages(), [10, 85])
        self.invoke(85, 102)
        self.assertEqual(self.percentages(), [10, 85])

    def test_f17_unsafe_home_rejected_before_fingerprint_open(self):
        self.home.mkdir(mode=0o700)
        real_fstat = os.fstat
        real_open = os.open
        for mode, foreign in ((0o755, False), (0o770, False), (0o700, True)):
            self.home.chmod(mode)
            def fstat(fd):
                info = real_fstat(fd)
                if foreign and info.st_ino == self.home.stat().st_ino:
                    fields = list(info)
                    fields[4] = os.getuid() + 1
                    return os.stat_result(fields)
                return info
            def checked_open(path, *args, **kwargs):
                self.assertNotEqual(path, "accounts-claude.last", "fingerprint opened under unsafe home")
                return real_open(path, *args, **kwargs)
            with self.subTest(mode=mode, foreign=foreign), patch.object(os, "fstat", side_effect=fstat), \
                    patch.object(os, "open", side_effect=checked_open):
                self.observer._deduplicated_append(self.home, "claude", b"fixture\n", {}, 100)
            self.assertFalse((self.home / "accounts-claude.last").exists())


class StateReviewTests(CollectorCase):
    def events(self):
        return [json.loads(row) for path in sorted((self.home / "spool").glob("*.jsonl"))
                for row in path.read_bytes().splitlines()]

    def test_f4_direct_session_and_turn_data_validate_all_strings(self):
        for kind in ("session.start", "session.update", "session.end", "turn.start", "turn.end"):
            for harness in ("claude", "codex"):
                good = dict(harness=harness, session_id="session-a")
                if kind.startswith("turn."):
                    good.update(turn_id="turn-a")
                    if kind == "turn.end":
                        good["duration_ms"] = 12
                else:
                    good.update(version="1.2.3")
                    if harness == "claude":
                        good.update(pid=4242, proc_start="start-a", name="lane-1", status="idle",
                                    kind="interactive", entrypoint="cli")
                self.assertEqual(self.collector._clean_data(kind, good), good)
                for field in ("session_id", "turn_id", "version", "proc_start", "name", "status", "kind", "entrypoint"):
                    if field not in good:
                        continue
                    for dirty in ("deploy 192.0.2.9", "unit@example.invalid", "/private/tree", "x" * 201):
                        with self.subTest(kind=kind, harness=harness, field=field, dirty=dirty):
                            try:
                                clean = self.collector._clean_data(kind, dict(good, **{field: dirty}))
                            except ValueError:
                                continue
                            self.assertFalse(clean.get(field), "unsafe field retained")

    def test_f4_old_register_state_cannot_emit_private_session_end(self):
        self.config()
        writer = self.spool()
        writer.state["claude"]["4242:session-a"] = dict(harness="claude", session_id="session-a", pid=4242,
            proc_start="start-a", status="idle", name="deploy 192.0.2.9", kind="interactive", entrypoint="cli", version="1.0")
        writer.save_state()
        writer.close()
        writer = self.spool()
        restored = json.dumps(writer.state)
        folder = self.home / "register"
        folder.mkdir()
        self.collector.ClaudeRegister(folder).poll(writer, 100)
        self.assertEqual([event["kind"] for event in self.events()], ["session.end"])
        self.assertNotIn("192.0.2.9", json.dumps(self.events()))
        self.assertNotIn("192.0.2.9", restored)

    def test_f4_direct_rollout_metadata_cannot_reach_spool_or_source(self):
        self.config()
        writer = self.spool()
        for kind in ("session.start", "turn.start", "token.usage", "compaction"):
            data = dict(harness="codex", session_id="session-a", turn_id="turn-a", version="1.0",
                        total_tokens=12, window_number=1)
            writer.emit(kind, data, 100, 1, adapter="codex-rollout", version="deploy 192.0.2.9")
        self.assertNotIn("192.0.2.9", json.dumps(self.events()))
        for kind in ("token.usage", "compaction"):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                writer.emit(kind, dict(harness="codex", session_id="deploy 192.0.2.9"), 100, 1,
                            adapter="codex-rollout")

    def test_f4_persisted_rollout_and_register_identifiers_are_sanitized(self):
        self.config()
        writer = self.spool()
        dirty = "deploy 192.0.2.9"
        codex = dict(offset=12, session_id="session-a", version="1.0", unsupported=False,
                     last_usage_ts=None, pending_usage=None)
        state = writer.state
        state["codex"] = {
            "bad-id": dict(codex, session_id=dirty),
            "bad-version": dict(codex, version=dirty),
            "bad-pending": dict(codex, pending_usage=dict(harness="codex", session_id=dirty, total_tokens=12)),
            "bad-time": dict(codex, pending_usage=dict(harness="codex", session_id="session-a", _observed_at=dirty)),
            "huge-time": dict(codex, pending_usage=dict(harness="codex", session_id="session-a", _observed_at=10 ** 1000)),
            "good": dict(codex, pending_usage=dict(harness="codex", session_id="session-a", total_tokens=12, _observed_at=90))}
        state["claude"] = {"4242:" + dirty: dict(harness="claude", pid=4242, session_id=dirty, status="idle", version="1.0")}
        clean = self.collector._validate_state(state)
        self.assertNotIn(dirty, json.dumps(clean))
        self.assertEqual(clean["codex"]["good"], state["codex"]["good"])
        self.assertEqual(clean["codex"]["good"]["pending_usage"]["_observed_at"], 90)


class ProbeReviewTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))

    def test_f15_padded_user_name_is_not_a_worktree_name(self):
        probe = load("probe")
        root = self.home / " fixture-user "
        admin = root / ".git"
        admin.mkdir(parents=True)
        (admin / "HEAD").write_text("ref: refs/heads/main\n")
        with patch.object(probe, "USER_NAMES", {"fixture-user"}), \
                patch.object(probe, "sh", side_effect=AssertionError("real reader")):
            self.assertEqual(probe._wt_record(str(root), str(admin), "main")["name"], "git")

    def test_f16_register_name_is_validated_before_process_label(self):
        probe = load("probe")
        table = {4242: dict(ppid=1, tool="claude", up=60, cpu=0.0, rss=1024)}
        for name in ("deploy 192.0.2.9", "unit@example.invalid", "/private/tree", " fixture-user ",
                     "lane-1\n", "x" * 65, 123, "lane-1", "task: worker"):
            safe = name in ("lane-1", "task: worker")
            with self.subTest(name=name), ExitStack() as stack:
                stack.enter_context(patch.object(probe.os, "listdir", return_value=["4242.json"]))
                stack.enter_context(patch.object(probe, "open", return_value=io.StringIO(json.dumps(dict(name=name, status="idle"))), create=True))
                stack.enter_context(patch.object(probe, "USER_NAMES", {"fixture-user"}))
                stack.enter_context(patch.object(probe, "sh", side_effect=AssertionError("real reader")))
                register = probe.claude_register()
                self.assertEqual(register[4242]["name"], name if safe else "")
                stack.enter_context(patch.object(probe, "claude_register", return_value=register))
                stack.enter_context(patch.object(probe, "process_table", return_value=table))
                stack.enter_context(patch.object(probe, "cwd_names", return_value={4242: "/synthetic/project"}))
                stack.enter_context(patch.object(probe, "tmux_panes", return_value={}))
                stack.enter_context(patch.object(probe, "open_files", return_value={}))
                groups = probe.processes(False, worktrees=lambda cwds: {})
                self.assertEqual(groups[0]["label"], name if safe else "project")


if __name__ == "__main__":
    unittest.main()
