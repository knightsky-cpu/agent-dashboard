"""FC1c regressions; fixtures are invented and probe readers are patched."""
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import subprocess
import shutil
import sys
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import patch

from tests.test_account_info import load, trusted_fixture_ancestors
from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe
from tests.test_collector_worktrees import data as worktree_data


@isolated_registry
class TrustTests(unittest.TestCase):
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

    def executable(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o700)
        return path

    def test_f1_refuses_env_options_assignments_chains_and_extra_words(self):
        self.executable("env", "")
        shutil.copyfile(sys.executable, self.bin / "env")
        self.executable("node", "")
        shutil.copyfile(sys.executable, self.bin / "node")
        for args in ("-S env node", "-S env PATH=evil node", "-S node", "-i node",
                     "VAR=value node", "env node", "node extra", "node-name", "node=value"):
            script = self.executable("claude", "#!%s %s\n" % (self.bin / "env", args))
            with self.subTest(args=args):
                self.assertFalse(self.af._command_execution(str(script), self.af.CLAUDE_ACCOUNT_ARGV, self.af.command_environment()))
                for runner in (self.af.subprocess_runner, self.ar.CommandRunner()):
                    with patch.object(subprocess, "Popen", side_effect=AssertionError("unsafe spawn")):
                        self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (127, b""))

    def test_f1_refuses_nested_scripts_and_absolute_extra_arguments(self):
        nested = self.executable("node", "#!/bin/sh\n")
        for line in ("#!%s\n" % nested, "#!/bin/sh -e extra\n"):
            with self.subTest(line=line):
                script = self.executable("claude", line)
                self.assertFalse(self.af._command_execution(str(script), self.af.CLAUDE_ACCOUNT_ARGV, self.af.command_environment()))

    def test_f1_accepts_simple_absolute_and_env_binary_interpreters(self):
        self.executable("env", "")
        shutil.copyfile(sys.executable, self.bin / "env")
        self.executable("node", "")
        shutil.copyfile(sys.executable, self.bin / "node")
        for line in ("#!/bin/sh\n", "#!%s node\n" % (self.bin / "env")):
            with self.subTest(line=line):
                self.assertTrue(self.af._command_execution(str(self.executable("claude", line)), self.af.CLAUDE_ACCOUNT_ARGV,
                                                       self.af.command_environment()))

    def test_f2_drops_ambiguous_resolved_path_folders(self):
        for name in ("sub" + os.pathsep + "rel", "sub\nrel"):
            folder = self.temp / name
            folder.mkdir(mode=0o700)
            link = self.temp / "link"
            link.symlink_to(folder)
            with self.subTest(name=name), patch.dict(os.environ, PATH=str(link)):
                self.assertEqual(self.af.command_environment()["PATH"], "")
            link.unlink()
        for part in (str(self.bin) + "/./", str(self.bin) + "/../bin", str(self.bin) + "\n"):
            with self.subTest(part=part), patch.dict(os.environ, PATH=part):
                self.assertEqual(self.af.command_environment()["PATH"], "")


class ObserverTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.observer = load("statusline_observer")

    def test_f3_trailing_slash_symlink_home_is_refused_by_both_append_paths(self):
        target = self.home / "target"
        target.mkdir(parents=True, mode=0o700)
        link = self.home / "link"
        link.symlink_to(target)
        for home in (str(link), str(link) + "/", str(link) + "///"):
            for function in (self.observer._append, self.observer._deduplicated_append):
                with self.subTest(home=home, function=function.__name__):
                    try:
                        args = (home, "claude", b"fixture\n")
                        if function == self.observer._deduplicated_append:
                            function(*args, {"account": {}}, 100)
                        else:
                            function(*args)
                    except (OSError, ValueError):
                        pass
                    self.assertEqual(list(target.iterdir()), [])

    def test_f3_relative_or_unsafe_home_is_refused_by_both_append_paths(self):
        self.home.mkdir(mode=0o700)
        for home in (os.path.relpath(self.home), str(self.home)):
            self.home.chmod(0o755)
            for function in (self.observer._append, self.observer._deduplicated_append):
                with self.subTest(home=home, function=function.__name__):
                    try:
                        args = (home, "claude", b"fixture\n")
                        if function == self.observer._deduplicated_append:
                            function(*args, {"account": {}}, 100)
                        else:
                            function(*args)
                    except (OSError, ValueError):
                        pass
                    self.assertEqual(list(self.home.iterdir()), [])


class NumericTests(CollectorCase):
    def test_f6_direct_numeric_fields_drop_nonfinite_and_nonnumeric_values(self):
        cases = (("token.usage", key) for key in ("total_tokens", "input_tokens", "output_tokens",
                 "context_window", "last_input_tokens", "observed_at"))
        cases = list(cases) + [("session.start", "pid"), ("session.update", "pid"),
                              ("session.end", "pid"), ("turn.end", "duration_ms"),
                              ("compaction", "window_number")]
        for kind, field in cases:
            for value in ("deploy 192.0.2.9", True, [], {}, float("inf"), float("nan"), 10 ** 1000):
                with self.subTest(kind=kind, field=field, value_type=type(value).__name__):
                    data = dict(harness="claude" if kind.startswith("session.") else "codex",
                                session_id="session-a", **{field: value})
                    if kind == "compaction":
                        data["window_number"] = value
                    self.assertNotIn(field, self.collector._clean_data(kind, data))
        for value in (0, 12, 1.5):
            data = dict(harness="codex", session_id="session-a", total_tokens=value)
            self.assertEqual(self.collector._clean_data("token.usage", data), data)

    def test_f6_rate_limit_numbers_and_restored_pending_usage_are_clean(self):
        self.config()
        writer = self.spool()
        data = dict(harness="codex", session_id="session-a", total_tokens="deploy 192.0.2.9",
                    input_tokens=12, rate_limits={"primary": {"used_percent": "/private/tree",
                    "window_minutes": True, "resets_at": float("inf")},
                    "secondary": {"used_percent": 25.5, "window_minutes": 30, "resets_at": 200}})
        expected = dict(harness="codex", session_id="session-a", input_tokens=12,
                        rate_limits={"primary": {}, "secondary": {"used_percent": 25.5,
                        "window_minutes": 30, "resets_at": 200}})
        self.assertEqual(self.collector._clean_data("token.usage", data), expected)
        data["rate_limits"]["primary"]["resets_at"] = "unit@example.invalid"
        name = "2026/01/01/rollout-a.jsonl"
        root = self.home / "rollouts"
        path = root / name
        path.parent.mkdir(parents=True)
        path.write_bytes(b"")
        writer.state["codex"][name] = dict(offset=0, session_id="session-a", version="1.0",
            unsupported=False, last_usage_ts=None, pending_usage=dict(data, _observed_at=90))
        writer.save_state()
        writer.close()
        writer = self.spool()
        self.assertEqual(writer.state["codex"][name]["pending_usage"], dict(expected, _observed_at=90))
        self.collector.CodexRollouts(root).poll(writer, 100)
        events = [json.loads(row) for path in writer.folder.glob("*.jsonl") for row in path.read_bytes().splitlines()]
        usage = [event["data"] for event in events if event["kind"] == "token.usage"]
        self.assertEqual(usage, [dict(expected, observed_at=90)])


class ProbeTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))

    def test_f9_process_fallback_labels_use_tool_for_unsafe_names(self):
        probe = load("probe")
        table = {4242: dict(ppid=1, tool="codex", up=60, cpu=0.0, rss=1024)}
        for label in ("deploy 192.0.2.9", "ssh 192.0.2.9", "unit@example.invalid",
                      "fixture-user", "bad/path", "lane-1", "task: worker"):
            for source in ("tmux", "folder"):
                with self.subTest(label=label, source=source), ExitStack() as stack:
                    stack.enter_context(patch.object(probe, "USER_NAMES", {"fixture-user"}))
                    stack.enter_context(patch.object(probe, "sh", side_effect=AssertionError("real reader")))
                    for method, result in (("process_table", table), ("cwd_names", {4242: "/synthetic/" + label}),
                                           ("tmux_panes", {4242: label} if source == "tmux" else {}),
                                           ("claude_register", {}), ("open_files", {})):
                        stack.enter_context(patch.object(probe, method, return_value=result))
                    expected = label if label in ("lane-1", "task: worker") else "codex"
                    # A slash in cwd is a path boundary, so its basename is safe.
                    if source == "folder" and label == "bad/path":
                        expected = "path"
                    self.assertEqual(probe.processes(False, worktrees=lambda cwds: {})[0]["label"], expected)

    def test_f9_worktree_names_are_address_free_at_both_boundaries(self):
        probe = load("probe")
        for label in ("deploy 192.0.2.9", "fixture-user", "lane-1"):
            root = self.home / label
            admin = root / ".git"
            admin.mkdir(parents=True)
            (admin / "HEAD").write_text("ref: refs/heads/main\n")
            expected = "lane-1" if label == "lane-1" else "git"
            with self.subTest(label=label), patch.object(probe, "USER_NAMES", {"fixture-user"}), \
                    patch.object(self.collector, "USER_NAMES", {"fixture-user"}, create=True):
                self.assertEqual(probe._wt_record(str(root), str(admin), "main")["name"], expected)
                value = worktree_data()
                value["repos"][0]["repo"] = label
                value["repos"][0]["worktrees"][0]["name"] = label
                # FC2c drops private inventory entries at emit, after the
                # original shape is validated, rather than inventing a name.
                clean = self.collector._privacy_data("git.worktrees",
                    self.collector._clean_data("git.worktrees", value, "sampler"))
                self.assertEqual(clean, value if label == "lane-1" else {"repos": []})

    def test_f5_register_status_uses_address_free_name_validation(self):
        probe = load("probe")
        for status in ("idle", "task: worker", "deploy 192.0.2.9", "/private/tree",
                       "unit@example.invalid", "fixture-user", "idle\n", 123):
            with self.subTest(status=status), ExitStack() as stack:
                stack.enter_context(patch.object(probe.os, "listdir", return_value=["4242.json"]))
                stack.enter_context(patch.object(probe, "open", return_value=io.StringIO(
                    json.dumps(dict(name="lane-1", status=status))), create=True))
                stack.enter_context(patch.object(probe, "USER_NAMES", {"fixture-user"}))
                stack.enter_context(patch.object(probe, "sh", side_effect=AssertionError("real reader")))
                self.assertEqual(probe.claude_register()[4242]["state"],
                                 status if status in ("idle", "task: worker") else "")


@isolated_registry
class ReaderTests(unittest.TestCase):
    def test_f8_reader_closes_shared_base_runner(self):
        ar = load("account_reader")
        with tempfile.TemporaryDirectory() as folder:
            runner = ar.af.CommandRunner()
            ar.Reader(Path(folder), runner=runner).close()
            self.assertTrue(runner.closed.is_set())


class LabelStateTests(CollectorCase):
    def test_f7_old_process_labels_are_sanitized_before_exit_after_restart(self):
        self.config()
        writer = self.spool()
        writer.state["procs"]["4242:k1"] = dict(pid=4242, start=100.0, tool="claude",
                                                 label="deploy 192.0.2.9")
        writer.save_state()
        writer.close()
        writer = self.spool()
        self.assertEqual(writer.state["procs"]["4242:k1"]["label"], "claude")
        probe = fake_probe()
        probe.processes = lambda darwin: []
        self.collector.sample_once(writer, probe, False, lambda pid: "k1", lambda key: 100, 101, 1)
        exits = [json.loads(row)["data"] for path in writer.folder.glob("*.jsonl")
                 for row in path.read_bytes().splitlines() if json.loads(row)["kind"] == "proc.exit"]
        self.assertEqual(exits, [dict(pid=4242, start=100.0, tool="claude", label="claude")])

    def test_f7_proc_events_replace_dirty_labels_with_plain_tool(self):
        with patch.object(self.collector, "USER_NAMES", {"fixture-user"}, create=True):
            for kind in ("proc.start", "proc.exit"):
                for label in ("deploy 192.0.2.9", "fixture-user", "unit@example.invalid", "bad/path", "lane-1"):
                    with self.subTest(kind=kind, label=label):
                        clean = self.collector._clean_data(kind, dict(pid=4242, start=100.0, tool="codex", label=label))
                        self.assertEqual(clean["label"], "lane-1" if label == "lane-1" else "codex")


if __name__ == "__main__":
    unittest.main()
