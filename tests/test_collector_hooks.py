"""Inbox tests use only invented lines and temporary collector homes."""
import importlib.util
import io
import json
import os
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe
from tests.test_lab_hook import CONTENT, CASES, ROOT


class HooksTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.inbox = self.home / "inbox"
        self.inbox.mkdir()
        self.path = self.inbox / "claude-session-1.jsonl"
        self.clock = FakeClock()

    def line(self, **changes):
        value = dict(v=1, kind="tool.start", ts=999.25,
                     data=dict(harness="claude", session_id="session-1", hook_pid=101,
                               tool_name="Read", tool_use_id="use-1"))
        value.update(changes)
        return json.dumps(value).encode() + b"\n"

    def adapter(self):
        self.assertTrue(hasattr(self.collector, "ClaudeHooks"), "hook inbox adapter is missing")
        return self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono)

    def events(self):
        return [json.loads(line) for path in sorted((self.home / "spool").glob("*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def test_emit_restart_partial_line_and_content_allowlist(self):
        raw = self.line()
        self.path.write_bytes(raw + raw[:-1])
        writer = self.spool()
        self.adapter().poll(writer, 1000)
        self.assertEqual(len(self.events()), 1)
        self.assertEqual(self.events()[0]["ts"], 999.25)
        self.assertEqual(self.events()[0]["provenance"], "observed")
        self.assertEqual(self.events()[0]["source"], dict(adapter="claude-hook", version="1"))
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual(len(self.events()), 1)
        with self.path.open("ab") as stream:
            stream.write(b"\n")
            value = json.loads(raw)
            value.update(CONTENT)
            value["data"].update(CONTENT)
            value["data"]["lab"] = dict(agent_id="lane-1", content="private-lab-marker")
            stream.write(json.dumps(value).encode() + b"\n")
        self.adapter().poll(writer, 1002)
        self.assertEqual(len(self.events()), 3)
        self.assertEqual(self.events()[-1]["data"]["lab"], dict(agent_id="lane-1"))
        serialized = json.dumps(self.events()) + (self.home / "state.json").read_text()
        self.assertNotIn("private-", serialized)

    def test_malformed_oversized_and_invalid_fields_report_fixed_reasons(self):
        invalid = json.loads(self.line())
        invalid["data"]["tool_name"] = "../bad"
        self.path.write_bytes(b"not-json\n" + b"x" * 4096 + b"\n" +
                              json.dumps(invalid).encode() + b"\n" + self.line())
        writer = self.spool()
        self.adapter().poll(writer, 1000)
        self.assertEqual([e["kind"] for e in self.events()],
                         ["adapter.unsupported"] * 3 + ["tool.start"])
        self.assertEqual([e["data"]["reason"] for e in self.events()[:3]],
                         ["missing or mistyped field", "line too long", "missing or mistyped field"])
        self.assertTrue(all(e["data"]["adapter"] == "claude-hook" for e in self.events()[:3]))

    def test_symlink_fifo_directory_and_symlinked_inbox_refused(self):
        target = self.home / "untouched"
        target.write_bytes(self.line())
        self.path.symlink_to(target)
        os.mkfifo(self.inbox / "claude-fifo.jsonl")
        (self.inbox / "claude-dir.jsonl").mkdir()
        writer = self.spool()
        self.adapter().poll(writer, 1000)
        self.assertEqual(self.events(), [])
        self.assertEqual(target.read_bytes(), self.line())
        linked = self.home / "linked"
        linked.symlink_to(self.inbox, target_is_directory=True)
        self.path.unlink()
        self.path.write_bytes(self.line())
        self.collector.ClaudeHooks(linked).poll(writer, 1001)
        self.assertEqual(self.events(), [])

    def test_quiet_consumed_file_deleted_but_partial_and_active_files_kept(self):
        self.path.write_bytes(self.line())
        partial = self.inbox / "claude-partial.jsonl"
        partial.write_bytes(self.line()[:-1])
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        adapter.poll(writer, 1059)
        self.assertTrue(self.path.exists())
        with self.path.open("ab") as stream:
            stream.write(self.line())
        adapter.poll(writer, 1060)
        self.assertTrue(self.path.exists())
        adapter.poll(writer, 1121)
        self.assertFalse(self.path.exists())
        self.assertTrue(partial.exists())
        self.assertEqual(len(self.events()), 2)

    def test_replacement_truncation_and_emit_failure_retry(self):
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        replacement = self.inbox / "replacement"
        replacement.write_bytes(self.line())
        replacement.replace(self.path)
        adapter.poll(writer, 1001)
        self.assertEqual(len(self.events()), 2)
        self.path.write_bytes(b"bad\n")
        adapter.poll(writer, 1002)
        with self.path.open("ab") as stream:
            stream.write(self.line())
        with patch.object(writer, "emit", side_effect=OSError("private-marker")):
            adapter.poll(writer, 1003)
        adapter.poll(writer, 1004)
        self.assertEqual([e["kind"] for e in self.events()],
                         ["tool.start", "tool.start", "adapter.unsupported", "tool.start"])

    def test_old_state_migrates_and_invalid_hook_state_is_pruned(self):
        writer = self.spool()
        writer.state["claude_hooks"] = {"../bad": {}, "claude-bad.jsonl": {"offset": -1}}
        writer.save_state()
        writer.close()
        writer = self.spool()
        self.path.write_bytes(self.line())
        self.adapter().poll(writer, 1000)
        self.assertEqual(len(self.events()), 1)
        self.assertEqual(set(writer.state["claude_hooks"]), {self.path.name})
        writer.state["claude_hooks"] = []
        writer.save_state()
        writer.close()
        with self.assertRaisesRegex(RuntimeError, "state unreadable"):
            self.spool()

    def test_run_loop_polls_hook_adapter_with_fake_probe(self):
        self.path.write_bytes(self.line())
        self.assertEqual(self.collector.run(
            self.home, fake_probe(), False, self.home / "register", self.home / "rollouts",
            "boot-alpha", lambda pid: "250", lambda key: 1000.0,
            self.clock.wall, self.clock.mono, self.clock.sleep,
            max_loops=1, install_signals=False), 0)
        self.assertEqual([e["kind"] for e in self.events()],
                         ["collector.start", "host.sample", "tool.start"])

    def test_codex_compaction_keeps_original_allowlist(self):
        data = dict(harness="codex", session_id="synthetic", window_number=2,
                    trigger="manual", hook_pid=101, lab={"content": "private-marker"})
        self.assertEqual(self.collector._clean_data("compaction", data),
                         dict(harness="codex", session_id="synthetic", window_number=2))

    def test_coverage_every_hook_roundtrips_through_spool_read_and_hub(self):
        modules = {}
        for name in ("lab_hook", "hub_store"):
            spec = importlib.util.spec_from_file_location(name, ROOT / ("skill/scripts/%s.py" % name))
            modules[name] = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(modules[name])
        for name, kind, fields in CASES:
            payload = dict(CONTENT, hook_event_name=name, session_id="session-1", **fields)
            payload["notification_type"] = "permission_prompt"
            if kind == "message.send":
                payload["tool_input"] = dict(CONTENT, recipient="lane-2")
            self.assertEqual(modules["lab_hook"].main(io.BytesIO(json.dumps(payload).encode()),
                             {"LAB_COLLECTOR_HOME": str(self.home), "LAB_PARENT_AGENT": "lead"}), 0)
        writer = self.spool()
        self.adapter().poll(writer, 1000)
        self.assertEqual([event["kind"] for event in self.events()], [case[1] for case in CASES])
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read 0", self.home, out, err, 1000), 0)
        self.assertEqual(err.getvalue(), "")
        lines = out.getvalue().splitlines()
        store = modules["hub_store"].Store(self.home / "hub.sqlite")
        self.addCleanup(store.db.close)
        self.assertEqual(store.ingest("alpha", json.loads(lines[0]), lines[1:], 0, 1000), (13, 0, False))
        bodies = [json.loads(row[0]) for row in store.db.execute("SELECT body FROM events ORDER BY id")]
        for body in bodies:
            self.assertEqual(body["data"]["lab"], {"parent": "lead"})
            self.assertEqual(body["provenance"], "observed")
        self.assertNotIn("private-", json.dumps(bodies))

    def test_coverage_inclusive_line_boundary_and_oversized_partial_restart(self):
        raw = self.line()
        self.path.write_bytes(raw[:-1] + b" " * (4096 - len(raw)) + b"\n" + b"x" * 4097)
        writer = self.spool()
        self.adapter().poll(writer, 1000)
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start"])
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual(len(self.events()), 1)
        with self.path.open("ab") as stream:
            stream.write(b"\n" + self.line())
        self.adapter().poll(writer, 1002)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "tool.start"])

    def test_coverage_all_required_hook_fields_revalidated_at_collector(self):
        from tests.test_hub_store_hooks import CASES as kinds
        for kind, fields in kinds.items():
            data = dict(harness="claude", session_id="session-1", hook_pid=101, **fields)
            self.assertEqual(self.collector._clean_data(kind, dict(data, **CONTENT)), data)
            for key in data:
                for bad in (None, [], True if key != "ok" else 1, "../bad", "bad\nvalue", "x" * 201):
                    with self.subTest(kind=kind, field=key, value=bad):
                        with self.assertRaises(ValueError):
                            self.collector._hook_data(kind, dict(data, **{key: bad}))

    def test_unreadable_file_keeps_offset_across_restart_and_other_files_continue(self):
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        other = self.inbox / "claude-session-2.jsonl"
        value = json.loads(self.line())
        value["data"]["session_id"] = "session-2"
        other.write_bytes(json.dumps(value).encode() + b"\n")
        open_file = os.open

        def unreadable(path, *args, **kwargs):
            if path == self.path.name:
                raise PermissionError("private-marker")
            return open_file(path, *args, **kwargs)

        with patch.object(self.collector.os, "open", side_effect=unreadable):
            adapter.poll(writer, 1001)
        self.assertEqual(len(self.events()), 2)
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1002)
        self.assertEqual(len(self.events()), 2)
