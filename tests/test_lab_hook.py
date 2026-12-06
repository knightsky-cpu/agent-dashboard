"""Synthetic hook inputs; all filesystem access stays in temporary homes."""
from contextlib import redirect_stdout, redirect_stderr
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
CONTENT = {key: "private-%s-marker" % key for key in (
    "prompt", "tool_input", "tool_response", "error", "message", "last_assistant_message",
    "compact_summary", "custom_instructions", "task_subject", "task_description", "content",
    "cwd", "transcript_path", "path", "command")}
CASES = [
    ("PreToolUse", "tool.start", {"tool_name": "Read", "tool_use_id": "use-1"}),
    ("PostToolUse", "tool.end", {"tool_name": "Read", "tool_use_id": "use-1", "ok": True}),
    ("PostToolUseFailure", "tool.end", {"tool_name": "Read", "tool_use_id": "use-1", "ok": False}),
    ("SubagentStart", "subagent.start", {"agent_id": "agent-1", "agent_type": "builder"}),
    ("SubagentStop", "subagent.stop", {"agent_id": "agent-1", "agent_type": "builder"}),
    ("PreToolUse", "message.send", {"tool_name": "SendMessage", "tool_use_id": "use-1", "recipient": "lane-2"}),
    ("PermissionRequest", "approval.wait", {"tool_name": "Read"}),
    ("Notification", "approval.wait", {}),
    ("TaskCreated", "task.create", {"task_id": "task-1", "teammate_name": "lane-1"}),
    ("TaskCompleted", "task.done", {"task_id": "task-1"}),
    ("Stop", "turn.stop", {"ok": True}),
    ("StopFailure", "turn.stop", {"ok": False, "error_type": "rate_limit"}),
    ("PreCompact", "compaction", {"trigger": "auto"}),
]


class HookTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        self.path = ROOT / "skill/scripts/lab_hook.py"
        self.assertTrue(self.path.exists(), "observer hook is missing")
        spec = importlib.util.spec_from_file_location("synthetic_hook", self.path)
        self.hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hook)

    def call(self, value, env=None):
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            result = self.hook.main(io.BytesIO(raw), dict(LAB_COLLECTOR_HOME=str(self.home), **(env or {})))
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, "", ""))

    def lines(self):
        return [json.loads(line) for path in self.home.glob("inbox/*.jsonl")
                for line in path.read_bytes().splitlines()]

    def test_all_hook_events_drop_every_content_field(self):
        for name, kind, fields in CASES:
            with self.subTest(event=name, kind=kind):
                payload = dict(CONTENT, hook_event_name=name, session_id="session-1", **fields)
                payload["notification_type"] = "permission_prompt"
                if kind == "message.send":
                    payload["tool_input"] = dict(CONTENT, recipient="lane-2")
                self.call(payload)
                event = self.lines()[-1]
                expected = dict(fields, harness="claude", session_id="session-1", hook_pid=os.getppid())
                if kind == "message.send":
                    expected.pop("tool_name")
                self.assertEqual(event["kind"], kind)
                self.assertEqual(event["data"], expected)
                self.assertEqual(set(event), {"v", "kind", "ts", "data"})
                self.assertEqual(event["v"], 1)
                self.assertIsInstance(event["ts"], float)
                for marker in CONTENT.values():
                    self.assertNotIn(marker, json.dumps(event))
        inbox = self.home / "inbox"
        self.assertEqual(stat.S_IMODE(inbox.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(next(inbox.glob("*.jsonl")).stat().st_mode), 0o600)

    def test_invalid_inputs_required_fields_and_identifiers_are_silent(self):
        good = dict(hook_event_name="PreToolUse", session_id="session-1", tool_name="Read", tool_use_id="use-1")
        for raw in (b"{", b"[1]", b"null", b"x" * (1048576 + 1), b'{"x":NaN}'):
            self.call(raw)
        for key in good:
            for bad in (None, True, [], "../bad", "bad\nvalue", "x" * 200):
                self.call(dict(good, **{key: bad}))
            missing = dict(good)
            missing.pop(key)
            self.call(missing)
        self.call(dict(good, hook_event_name="Notification", notification_type="other"))
        self.assertEqual(self.lines(), [])

    def test_optional_values_and_declared_lab_identity(self):
        self.call(dict(hook_event_name="PostToolUse", session_id="session-1", tool_name="Read",
                       tool_use_id="use-1", agent_id="../bad", duration_ms=True),
                  dict(LAB_AGENT_ID="lane-1", LAB_ROLE="builder", LAB_TASK_ID="task-1", LAB_PARENT_AGENT="lead"))
        data = self.lines()[-1]["data"]
        self.assertEqual(data["lab"], dict(agent_id="lane-1", role="builder", task_id="task-1", parent="lead"))
        self.assertNotIn("agent_id", data)
        self.assertNotIn("duration_ms", data)
        for bad in (-1, float("inf"), "12", 86400001):
            self.call(dict(hook_event_name="PostToolUse", session_id="session-1", tool_name="Read",
                           tool_use_id="use-1", duration_ms=bad), dict(LAB_AGENT_ID="../bad", LAB_ROLE="bad\nrole"))
        self.assertNotIn("lab", self.lines()[-1]["data"])
        self.call(dict(hook_event_name="PostToolUse", session_id="session-1", tool_name="Read",
                       tool_use_id="use-1", duration_ms=12.5))
        self.assertEqual(self.lines()[-1]["data"]["duration_ms"], 12.5)

    def test_symlinks_nonregular_files_and_size_cap_are_refused(self):
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir()
        path = inbox / "claude-session-1.jsonl"
        target = self.home / "untouched"
        target.write_bytes(b"unchanged")
        path.symlink_to(target)
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        self.assertEqual(target.read_bytes(), b"unchanged")
        path.unlink()
        os.mkfifo(path)
        self.call(good)
        path.unlink()
        path.write_bytes(b"x" * 1048576)
        self.call(good)
        self.assertEqual(path.stat().st_size, 1048576)
        path.unlink()
        inbox.rmdir()
        inbox.symlink_to(self.home, target_is_directory=True)
        self.call(good)
        self.assertFalse((self.home / path.name).exists())

    def test_permission_failure_and_output_line_cap(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        with patch.object(self.hook.os, "open", side_effect=PermissionError("private-error-marker")):
            self.call(good)
        with patch.object(self.hook, "MAX_LINE_BYTES", 32):
            self.call(good)
        self.assertEqual(self.lines(), [])

    def test_nonfinite_json_constant_drops_even_otherwise_valid_event(self):
        for constant in (b"NaN", b"Infinity", b"-Infinity"):
            self.call(b'{"hook_event_name":"Stop","session_id":"session-1","content":' + constant + b'}')
        self.assertEqual(self.lines(), [])

    def test_coverage_read_is_capped_once_and_append_is_one_write(self):
        raw = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        stream = io.BytesIO(raw)
        with patch.object(stream, "read", wraps=stream.read) as read:
            with patch.object(self.hook.os, "write", wraps=os.write) as write:
                self.assertEqual(self.hook.main(stream, {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
                self.assertEqual(write.call_count, 1)
            read.assert_called_once_with(1048577)
        self.assertEqual(len(self.lines()), 1)

    def test_coverage_required_fields_for_each_hook_and_invalid_optional_fields(self):
        for name, kind, fields in CASES:
            payload = dict(hook_event_name=name, session_id="session-1", **fields)
            payload["notification_type"] = "permission_prompt"
            if kind == "message.send":
                payload["tool_input"] = {"recipient": "lane-2"}
            required = {"session_id"} | (set(fields) - {"ok", "teammate_name", "error_type"})
            if kind == "approval.wait":
                required.discard("tool_name")
            for key in required:
                missing = dict(payload)
                missing.pop(key)
                # SendMessage's identifying tool name changes the mapping when absent.
                if kind == "message.send" and key == "recipient":
                    missing["tool_input"] = {"recipient": "../bad"}
                self.call(missing)
        self.assertEqual(self.lines(), [])
        self.call(dict(hook_event_name="StopFailure", session_id="session-1", error_type="bad error text"))
        self.assertNotIn("error_type", self.lines()[-1]["data"])

    def test_cli_zero_exit_silence_and_latency(self):
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        started = time.perf_counter()
        result = subprocess.run([sys.executable, "-I", str(self.path)], input=payload,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env={"LAB_COLLECTOR_HOME": str(self.home)}, timeout=5)
        elapsed = time.perf_counter() - started
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(len(self.lines()), 1)
        self.assertLess(elapsed, 0.05)

    def test_lane_python39_syntax(self):
        from tests.test_collector_syntax import violations
        for name in ("skill/scripts/lab_hook.py", "skill/scripts/collector.py", "skill/scripts/hub_store.py",
                     "tests/test_lab_hook.py", "tests/test_collector_hooks.py", "tests/test_hub_store_hooks.py"):
            self.assertEqual(violations((ROOT / name).read_text()), [], name)
