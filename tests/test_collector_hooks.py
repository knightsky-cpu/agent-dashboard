"""Inbox tests use only invented lines and temporary collector homes."""
import importlib.util
import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
import subprocess
import sys
import threading
import time
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe
from tests.test_lab_hook import CONTENT, CASES, ROOT, HOSTILE_METADATA


class HooksTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.inbox = self.home / "inbox"
        self.inbox.mkdir(mode=0o700)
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

    def test_shared_non_subagent_inbox_metadata_drops_claude_agent_id(self):
        writer = self.spool()
        cases = (("tool.start", dict(tool_name="Read", tool_use_id="use-1")),
                 ("tool.end", dict(tool_name="Read", tool_use_id="use-1", ok=True)),
                 ("compaction", dict(trigger="auto")), ("turn.stop", dict(ok=False)))
        for harness in ("codex", "agy", "claude"):
            with self.subTest(harness=harness):
                common = dict(harness=harness, session_id="session-1", hook_pid=101,
                              lab={"agent_id": "lane-1"})
                contaminated = [(kind, dict(common, agent_id="agent-1", **fields))
                                for kind, fields in cases]
                expected = []
                for kind, data in contaminated:
                    clean = dict(data)
                    if harness != "claude" or kind == "compaction":
                        clean.pop("agent_id")
                    expected.append((kind, clean))
                path = self.inbox / (harness + "-session-1.jsonl")
                path.write_bytes(b"".join(self.line(kind=kind, data=data) for kind, data in contaminated))
                before = len(self.events())
                adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
                adapter.poll(writer, 1000)
                added = self.events()[before:]
                self.assertEqual([(event["kind"], event["data"]) for event in added], expected)
                self.assertTrue(all(event["source"]["adapter"] == harness + "-hook" for event in added))
                self.assertFalse(path.exists())

    def test_agy_no_tool_call_outcome_survives_inbox_to_spool(self):
        writer = self.spool()
        data = dict(harness="agy", session_id="session-1", hook_pid=101,
                    ok=True, error_type="NO_TOOL_CALL")
        (self.inbox / "agy-session-1.jsonl").write_bytes(self.line(kind="turn.stop", data=data))
        self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness="agy").poll(writer, 1000)
        events = self.events()
        self.assertEqual([(event["kind"], event["data"]) for event in events], [("turn.stop", data)])
        self.assertEqual(events[0]["source"]["adapter"], "agy-hook")

    def test_claude_unknown_kind_is_rejected_and_next_good_line_arrives(self):
        writer = self.spool()
        self.path.write_bytes(self.line(kind="future.event") + self.line())
        adapter = self.adapter()
        adapter.poll(writer, 1000)
        events = self.events()
        self.assertEqual([event["kind"] for event in events], ["adapter.unsupported", "tool.start"])
        self.assertEqual(events[0]["data"], dict(adapter="claude-hook", reason="missing or mistyped field"))
        self.assertEqual(events[1]["data"], json.loads(self.line())["data"])
        self.assertTrue(all(event["source"]["adapter"] == "claude-hook" for event in events))
        self.assertEqual(list(self.inbox.iterdir()), [])
        adapter.poll(writer, 1001)
        self.assertEqual(self.events(), events)

    def test_shared_contract_revalidates_required_optional_and_lab_fields(self):
        from tests.test_hub_store_hooks import SHARED_CASES, SHARED_OPTIONAL
        for harness in ("codex", "agy"):
            for kind, fields in SHARED_CASES.items():
                with self.subTest(harness=harness, kind=kind):
                    data = dict(harness=harness, session_id="session-1", hook_pid=101, **fields)
                    self.assertEqual(self.collector._hook_data(kind, dict(data, **CONTENT)), data)
                    full = dict(data, **SHARED_OPTIONAL.get(kind, {}))
                    full["lab"] = dict(agent_id="lane-1", role="builder", task_id="task-1", parent="lead")
                    self.assertEqual(self.collector._hook_data(kind, full), full)
                    for key in data:
                        missing = dict(data)
                        missing.pop(key)
                        with self.assertRaises(ValueError, msg=(harness, kind, key)):
                            self.collector._hook_data(kind, missing)
                    invalid = dict(data, ok=1, agent_type="192.0.2.1", parent="10_0.0.1",
                        error_type="free_text", duration_ms=25, recipient="lane-2",
                        lab={"parent": "192.0.2.1"})
                    self.assertEqual(self.collector._hook_data(kind, invalid), data)

    def test_shared_compaction_source_uses_hook_contract_even_with_rollout_fields(self):
        writer = self.spool()
        good = dict(harness="codex", session_id="session-1", hook_pid=101, trigger="auto")
        writer.emit("compaction", dict(good, window_number=2), 1000, 50, adapter="codex-hook")
        self.assertEqual(self.events()[-1]["data"], good)
        with self.assertRaises(ValueError):
            writer.emit("compaction", dict(harness="codex", session_id="../bad", window_number=2),
                        1000, 50, adapter="codex-hook")

    def test_shared_inboxes_report_claude_only_kinds_and_continue_draining(self):
        writer = self.spool()
        for harness in ("codex", "agy"):
            with self.subTest(harness=harness):
                common = dict(harness=harness, session_id="session-1", hook_pid=101)
                cases = (("message.send", dict(tool_use_id="use-1", recipient="lane-2")),
                         ("approval.wait", {}), ("task.create", dict(task_id="task-1")),
                         ("task.done", dict(task_id="task-1")))
                raw = b""
                for kind, fields in cases:
                    data = dict(common, **fields)
                    raw += self.line(kind=kind, data=data)
                good = dict(common, tool_name="Read", tool_use_id="use-2")
                path = self.inbox / (harness + "-session-1.jsonl")
                path.write_bytes(raw + self.line(data=good))
                before = len(self.events())
                adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
                adapter.poll(writer, 1000)
                added = self.events()[before:]
                self.assertEqual([event["kind"] for event in added],
                                 ["adapter.unsupported"] * 4 + ["tool.start"])
                self.assertEqual([event["data"] for event in added],
                    [dict(adapter=harness + "-hook", reason="missing or mistyped field")] * 4 + [good])
                self.assertTrue(all(event["source"]["adapter"] == harness + "-hook" for event in added))
                self.assertEqual(list(self.inbox.iterdir()), [])
                adapter.poll(writer, 1001)
                self.assertEqual(len(self.events()), before + 5)

    def test_shared_hook_data_rejects_claude_only_kinds(self):
        from tests.test_hub_store_hooks import CASES as claude_cases
        for harness in ("codex", "agy"):
            for kind in ("message.send", "approval.wait", "task.create", "task.done"):
                data = dict(harness=harness, session_id="session-1", hook_pid=101, **claude_cases[kind])
                with self.subTest(harness=harness, kind=kind), self.assertRaises(ValueError):
                    self.collector._hook_data(kind, data)

    def test_spool_rejects_shared_hook_source_mismatches_before_reserving_sequence(self):
        writer = self.spool()
        for harness in ("codex", "agy"):
            for other in ("claude", "agy" if harness == "codex" else "codex"):
                with self.subTest(source=harness, harness=other):
                    data = dict(harness=other, session_id="session-1", hook_pid=101,
                                trigger="auto", window_number=2)
                    before = self.snapshot()
                    with self.assertRaises(ValueError):
                        writer.emit("compaction", data, 1000, 50, adapter=harness + "-hook")
                    self.assertEqual(self.snapshot(), before)
                    self.assertEqual(writer.state["host_seq"], 0)

    def test_non_codex_compaction_with_rollout_fields_keeps_hook_validation(self):
        writer = self.spool()
        for harness in ("claude", "agy"):
            good = dict(harness=harness, session_id="session-1", hook_pid=101, trigger="auto")
            with self.subTest(harness=harness):
                writer.emit("compaction", dict(good, window_number=2), 1000, 50)
                self.assertEqual(self.events()[-1]["data"], good)
                before = self.snapshot()
                with self.assertRaises(ValueError):
                    writer.emit("compaction", dict(harness=harness, session_id="../bad", window_number=2),
                                1000, 50)
                self.assertEqual(self.snapshot(), before)

    def test_hook_adapter_constructor_refuses_unrecognized_harness(self):
        for harness in ("other", "", None):
            with self.subTest(harness=harness), self.assertRaises(ValueError):
                self.collector.ClaudeHooks(self.inbox, harness=harness)

    def test_shared_state_validation_prunes_wrong_prefixes_and_rejects_wrong_types(self):
        writer = self.spool()
        for harness in ("codex", "agy"):
            key = harness + "_hooks"
            writer.state[key] = {"../bad": {}, "claude-session-1.jsonl": {"offset": -1}}
            writer.save_state()
            writer.close()
            writer = self.spool()

            self.assertEqual(writer.state[key], {})
            writer.state[key] = []
            writer.save_state()
            writer.close()
            with self.assertRaisesRegex(RuntimeError, "state unreadable"):
                self.spool()
            # Repair only this invented test state for the next harness case.
            state = json.loads((self.home / "state.json").read_text())
            state[key] = {}
            (self.home / "state.json").write_text(json.dumps(state))
            writer = self.spool()

    def test_shared_hooks_roundtrip_through_inbox_spool_read_and_hub(self):
        from tests.test_lab_address import load
        from tests.test_hub_store_hooks import SHARED_CASES
        hub = load("hub_store")
        codex = load("codex_hook")
        agy = load("agy_hook")
        expected = []
        codex_names = {"tool.start": "PreToolUse", "tool.end": "PostToolUse",
                      "subagent.start": "SubagentStart", "subagent.stop": "SubagentStop",
                      "compaction": "PreCompact", "turn.stop": "Stop"}
        for kind, fields in SHARED_CASES.items():
            payload = dict(CONTENT, hook_event_name=codex_names[kind], session_id="session-1", **fields)
            self.assertEqual(codex.main(io.BytesIO(json.dumps(payload).encode()),
                {"LAB_COLLECTOR_HOME": str(self.home), "LAB_AGENT_ID": "lane-1"}), 0)
            expected.append((kind, "codex"))
        for name, kind, fields in (("PreToolUse", "tool.start", {}), ("PostToolUse", "tool.end", {}),
            ("Stop", "turn.stop", {"terminationReason": "NO_TOOL_CALL"}),
            ("SessionStart", "subagent.start", {"conversationId": "child-1", "rootConversationId": "session-1"})):
            payload = dict(hookEventName=name, conversationId="session-1", rootConversationId="session-1",
                toolCall={"name": "Read", "id": "use-1", "args": CONTENT}, lastUserInput="private-input-marker")
            payload.update(fields)
            self.assertEqual(agy.main(io.BytesIO(json.dumps(payload).encode()),
                {"LAB_COLLECTOR_HOME": str(self.home), "LAB_AGENT_ID": "lane-1"}), 0)
        writer = self.spool()
        for harness in ("codex", "agy"):
            self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness).poll(writer, 1000)
        # The child has its own file; compare semantic records independent of listing order.
        expected.extend((kind, "agy") for kind in ("tool.start", "tool.end", "turn.stop", "subagent.start"))
        self.assertCountEqual([(e["kind"], e["data"]["harness"]) for e in self.events()], expected)
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read 0", self.home, out, err, 1000), 0)
        lines = out.getvalue().splitlines()
        store = hub.Store(self.home / "hub.sqlite")
        self.addCleanup(store.db.close)
        self.assertEqual(store.ingest("alpha", json.loads(lines[0]), lines[1:], 0, 1000), (10, 0, False))
        bodies = store.events_since(0, 20)
        self.assertTrue(all(body["data"]["lab"] == {"agent_id": "lane-1"} for body in bodies))
        self.assertNotIn("private-", json.dumps(bodies))
        self.assertTrue(all("ok" not in body["data"] for body in bodies if body["data"]["harness"] == "codex"))

    def test_shared_inboxes_restart_complete_partial_lines_and_retire(self):
        writer = self.spool()
        for harness in ("codex", "agy"):
            with self.subTest(harness=harness):
                path = self.inbox / (harness + "-session-1.jsonl")
                data = dict(harness=harness, session_id="session-1", hook_pid=101,
                            tool_name="Read", tool_use_id="use-1")
                raw = self.line(data=data)
                path.write_bytes(raw + raw[:-1])
                adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
                before = len(self.events())
                adapter.poll(writer, 1000)
                self.assertEqual(len(self.events()), before + 1)
                saved = json.loads((self.home / "state.json").read_text())
                self.assertEqual(saved[harness + "_hooks"][path.name]["offset"], len(raw))
                writer.close()
                writer = self.spool()
                adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
                adapter.poll(writer, 1001)
                self.assertEqual(len(self.events()), before + 1)
                with path.open("ab") as stream:
                    stream.write(b"\nnot-json\n" + b"x" * 4096 + b"\n" + raw)
                adapter.poll(writer, 1002)
                added = self.events()[before:]
                self.assertEqual([event["kind"] for event in added],
                    ["tool.start", "tool.start", "adapter.unsupported", "adapter.unsupported", "tool.start"])
                self.assertTrue(all(event["source"] == dict(adapter=harness + "-hook", version="1")
                                    for event in added))
                self.assertEqual([event["data"]["reason"] for event in added[2:4]],
                                 ["missing or mistyped field", "line too long"])
                self.assertFalse(path.exists())
                self.assertEqual(list(self.inbox.glob(".draining-*")), [])

    def test_shared_adapters_are_polled_by_run_loop_and_do_not_cross_consume(self):
        for harness in ("claude", "codex", "agy"):
            data = dict(harness=harness, session_id="session-1", hook_pid=101,
                        tool_name="Read", tool_use_id="use-1", lab={"parent": "lead"}, **CONTENT)
            (self.inbox / (harness + "-session-1.jsonl")).write_bytes(self.line(data=data))
        self.assertEqual(self.collector.run(self.home, fake_probe(), False,
            self.home / "register", self.home / "rollouts", "boot-alpha", lambda pid: "250",
            lambda key: 1000.0, self.clock.wall, self.clock.mono, self.clock.sleep,
            max_loops=1, install_signals=False), 0)
        events = self.events()
        self.assertEqual([event["kind"] for event in events],
                         ["collector.start", "host.sample"] + ["tool.start"] * 3)
        self.assertEqual([event["source"]["adapter"] for event in events[2:]],
                         ["claude-hook", "codex-hook", "agy-hook"])
        self.assertNotIn("private-", json.dumps(events))

    def test_shared_retirement_drains_racing_append_and_preserves_fresh_file(self):
        writer = self.spool()
        rename = self.collector.os.rename
        for harness in ("codex", "agy"):
            with self.subTest(harness=harness):
                path = self.inbox / (harness + "-session-1.jsonl")
                data = dict(harness=harness, session_id="session-1", hook_pid=101,
                            tool_name="Read", tool_use_id="use-1")
                raw = self.line(data=data)
                path.write_bytes(raw)
                adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
                before = len(self.events())
                def race(source, destination, **kwargs):
                    saved = json.loads((self.home / "state.json").read_text())
                    self.assertEqual(saved[harness + "_hooks"][destination]["offset"], len(raw))
                    with path.open("ab") as stream:
                        stream.write(self.line(data=dict(data, tool_use_id="use-2")))
                    rename(source, destination, **kwargs)
                    path.write_bytes(self.line(data=dict(data, tool_use_id="use-3")))
                with patch.object(self.collector.os, "rename", side_effect=race):
                    adapter.poll(writer, 1000)
                self.assertEqual([e["data"]["tool_use_id"] for e in self.events()[before:]], ["use-1", "use-2"])
                self.assertEqual(list(self.inbox.glob(".draining-*")), [])
                adapter.poll(writer, 1001)
                self.assertEqual([e["data"]["tool_use_id"] for e in self.events()[before:]], ["use-1", "use-2", "use-3"])

    def test_shared_sources_reject_symlinks_and_mismatched_sessions_or_harnesses(self):
        writer = self.spool()
        for harness in ("codex", "agy"):
            adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
            path = self.inbox / (harness + "-session-1.jsonl")
            target = self.home / (harness + "-untouched")
            target.write_bytes(self.line())
            path.symlink_to(target)
            adapter.poll(writer, 1000)
            self.assertEqual(self.events(), [])
            self.assertEqual(target.read_bytes(), self.line())
            path.unlink()
            os.mkfifo(path)
            adapter.poll(writer, 1001)
            self.assertEqual(self.events(), [])
            path.unlink()
        before = 0
        for harness in ("codex", "agy"):
            adapter = self.collector.ClaudeHooks(self.inbox, mono=self.clock.mono, harness=harness)
            path = self.inbox / (harness + "-session-1.jsonl")
            good = dict(harness=harness, session_id="session-1", hook_pid=101,
                        tool_name="Read", tool_use_id="use-1")
            path.write_bytes(self.line(data=dict(good, harness="claude")) +
                             self.line(data=dict(good, session_id="session-2")))
            adapter.poll(writer, 1002)
            added = self.events()[before:]
            self.assertEqual([e["kind"] for e in added], ["adapter.unsupported"] * 2)
            self.assertTrue(all(e["data"]["adapter"] == harness + "-hook" for e in added))
            before += 2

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

    def test_consumed_files_retire_promptly_while_partial_files_wait(self):
        self.path.write_bytes(self.line())
        partial = self.inbox / "claude-partial.jsonl"
        partial.write_bytes(self.line()[:-1])
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        self.assertFalse(self.path.exists())
        with self.path.open("ab") as stream:
            stream.write(self.line())
        adapter.poll(writer, 1001)
        self.assertFalse(self.path.exists())
        self.assertTrue(partial.exists())
        self.assertEqual(list(self.inbox.glob(".draining-*")), [])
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
        self.path.write_bytes(self.line() + self.line()[:-1])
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
                payload["tool_input"] = dict(CONTENT, to="lane-2")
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
        self.path.write_bytes(self.line() + self.line()[:-1])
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

    def test_removal_race_drains_old_file_and_preserves_fresh_hook_file(self):
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        rename, unlink = os.rename, os.unlink
        injected = []

        def append_before_removal():
            injected.append(True)
            with self.path.open("ab") as stream:
                stream.write(self.line())

        def racing_rename(source, target, *args, **kwargs):
            if source == self.path.name and not injected:
                append_before_removal()
                result = rename(source, target, *args, **kwargs)
                # A hook after rename must use a fresh canonical inbox file.
                self.path.write_bytes(self.line())
                return result
            return rename(source, target, *args, **kwargs)

        def racing_unlink(name, *args, **kwargs):
            if name == self.path.name and not injected:
                append_before_removal()
            return unlink(name, *args, **kwargs)

        with patch.object(self.collector.os, "rename", side_effect=racing_rename):
            with patch.object(self.collector.os, "unlink", side_effect=racing_unlink):
                adapter.poll(writer, 1000)
                self.assertEqual(len(self.events()), 2)
                self.assertEqual(list(self.inbox.glob(".draining-*")), [])
                self.assertTrue(self.path.exists())
                adapter.poll(writer, 1121)
        self.assertEqual(injected, [True])
        self.assertEqual(len(self.events()), 3)
        self.assertFalse(self.path.exists())
        self.assertEqual(list(self.inbox.glob(".draining-*")), [])

    def test_7000_hook_calls_with_regular_polls_deliver_every_event(self):
        spec = importlib.util.spec_from_file_location("synthetic_hook", ROOT / "skill/scripts/lab_hook.py")
        hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hook)
        self.inbox.chmod(0o700)
        writer, adapter = self.spool(), self.adapter()
        for index in range(7000):
            payload = json.dumps(dict(hook_event_name="PreToolUse", session_id="session-1",
                                      tool_name="Read", tool_use_id="use-%s" % index)).encode()
            self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
            if (index + 1) % 100 == 0:
                adapter.poll(writer, 1000 + index / 1000)
        events = self.events()
        self.assertEqual(len(events), 7000)
        self.assertEqual([event["data"]["tool_use_id"] for event in events],
                         ["use-%s" % index for index in range(7000)])

    def hook_module(self):
        spec = importlib.util.spec_from_file_location("synthetic_hook", ROOT / "skill/scripts/lab_hook.py")
        hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hook)
        self.inbox.chmod(0o700)
        return hook

    def test_hook_reopens_if_its_descriptor_was_retired_before_append(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        original = os.open
        raced = []

        def opened_before_retirement(name, *args, **kwargs):
            descriptor = original(name, *args, **kwargs)
            if name == self.path.name and not raced:
                raced.append(True)
                adapter.poll(writer, 1000)
                self.assertFalse(self.path.exists())
            return descriptor

        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        with patch.object(hook.os, "open", side_effect=opened_before_retirement):
            self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
        adapter.poll(writer, 1001)
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start", "turn.stop"])

    def test_retirement_waits_for_open_writer_then_drains_after_restart(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        original = os.write
        raced = []

        def paused_writer(descriptor, raw):
            if not raced:
                raced.append(True)
                adapter.poll(writer, 1000)
                # A writer's lock now prevents even the first read. Retirement
                # waits until the next poll, after that writer has committed.
                self.assertTrue(self.path.exists())
                self.assertEqual(self.events(), [])
                self.assertEqual(list(self.inbox.glob(".draining-*")), [])
            return original(descriptor, raw)

        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        with patch.object(hook.os, "write", side_effect=paused_writer):
            self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start", "turn.stop"])
        self.assertEqual(list(self.inbox.glob(".draining-*")), [])

    def test_hook_rechecks_inode_when_a_sibling_recreated_the_retired_name(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        original = os.open
        raced = []

        def opened_before_retirement(name, *args, **kwargs):
            descriptor = original(name, *args, **kwargs)
            if name == self.path.name and not raced:
                raced.append(True)
                adapter.poll(writer, 1000)
                self.assertFalse(self.path.exists())
                # Unlike ENOENT, stat now succeeds but identifies a sibling's
                # fresh file. Writing the old descriptor would lose this hook.
                self.path.write_bytes(self.line().replace(b"use-1", b"use-2"))
            return descriptor

        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        with patch.object(hook.os, "open", side_effect=opened_before_retirement):
            self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
        adapter.poll(writer, 1001)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "tool.start", "turn.stop"])
        self.assertEqual([event["data"]["tool_use_id"] for event in self.events()[:2]], ["use-1", "use-2"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_final_size_is_refreshed_after_writer_commits_before_final_lock(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        paused, release = threading.Event(), threading.Event()
        write, rename, flock = os.write, os.rename, self.collector.fcntl.flock
        results = []
        payload = json.dumps(dict(hook_event_name="PreToolUse", session_id="session-1",
                                  tool_name="Read", tool_use_id="use-2")).encode()

        def run_hook():
            results.append(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}))

        thread = threading.Thread(target=run_hook)

        def pause_before_write(descriptor, raw):
            if threading.current_thread() is thread:
                paused.set()
                if not release.wait(5):
                    raise RuntimeError("synthetic writer wait expired")
            return write(descriptor, raw)

        def start_writer_before_rename(source, target, **kwargs):
            thread.start()
            self.assertTrue(paused.wait(5))
            return rename(source, target, **kwargs)

        def commit_before_final_lock(descriptor, operation):
            if threading.current_thread() is not thread and operation == hook.fcntl.LOCK_EX | hook.fcntl.LOCK_NB:
                # The post-rename fstat has already happened. Commit now, so
                # only a fresh size check under this lock sees the new event.
                release.set()
                thread.join(5)
                self.assertFalse(thread.is_alive())
            return flock(descriptor, operation)

        with patch.object(hook.os, "write", side_effect=pause_before_write):
            with patch.object(self.collector.os, "rename", side_effect=start_writer_before_rename):
                with patch.object(self.collector.fcntl, "flock", side_effect=commit_before_final_lock):
                    try:
                        adapter.poll(writer, 1000)
                    finally:
                        release.set()
                        if thread.ident is not None:
                            thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(results, [0])
        self.assertEqual(len(list(self.inbox.glob(".draining-*"))), 1)
        adapter.poll(writer, 1001)
        self.assertEqual([event["data"]["tool_use_id"] for event in self.events()], ["use-1", "use-2"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_final_unlink_lock_preserves_writer_paused_across_rename(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        paused, release = threading.Event(), threading.Event()
        write, rename = os.write, os.rename
        results = []
        payload = json.dumps(dict(hook_event_name="PreToolUse", session_id="session-1",
                                  tool_name="Read", tool_use_id="use-2")).encode()

        def run_hook():
            results.append(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}))

        thread = threading.Thread(target=run_hook)

        def pause_before_write(descriptor, raw):
            if threading.current_thread() is thread:
                # The real hook has acquired LOCK_EX and checked the canonical
                # inode, but has not changed its size. The post-rename drain
                # therefore has nothing to read and cannot substitute its lock.
                paused.set()
                if not release.wait(5):
                    raise RuntimeError("synthetic writer wait expired")
            return write(descriptor, raw)

        def start_writer_before_rename(source, target, **kwargs):
            thread.start()
            self.assertTrue(paused.wait(5))
            return rename(source, target, **kwargs)

        with patch.object(hook.os, "write", side_effect=pause_before_write):
            with patch.object(self.collector.os, "rename", side_effect=start_writer_before_rename):
                try:
                    adapter.poll(writer, 1000)
                    retained = list(self.inbox.glob(".draining-*"))
                finally:
                    release.set()
                    if thread.ident is not None:
                        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(results, [0])
        self.assertEqual(len(retained), 1, "the locked retired inode must survive unlink")
        adapter.poll(writer, 1001)
        self.assertEqual([event["data"]["tool_use_id"] for event in self.events()], ["use-1", "use-2"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_canonical_checkpoint_is_removed_before_unlink_even_after_crash(self):
        class Crash(BaseException):
            pass

        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        unlink, save = os.unlink, writer.save_state
        snapshots, crashed = [], []

        def crash_after_unlink(name, **kwargs):
            snapshots.append(json.loads((self.home / "state.json").read_text())["claude_hooks"])
            unlink(name, **kwargs)
            crashed.append(True)
            raise Crash()

        def save_before_crash_only():
            if not crashed:
                save()

        with patch.object(self.collector.os, "unlink", side_effect=crash_after_unlink):
            with patch.object(writer, "save_state", side_effect=save_before_crash_only):
                with self.assertRaises(Crash):
                    adapter.poll(writer, 1000)
        self.assertEqual(len(snapshots), 1)
        self.assertNotIn(self.path.name, snapshots[0])
        self.assertEqual(len(snapshots[0]), 1)  # Only the private recovery entry remains.
        writer.close()
        self.path.write_bytes(self.line().replace(b"use-1", b"use-2"))
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual([event["data"]["tool_use_id"] for event in self.events()], ["use-1", "use-2"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_dead_writer_tail_is_separated_from_next_hook_event(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line() + b'{"v":1,"kind":')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
        adapter.poll(writer, 1001)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "turn.stop"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_short_positional_reads_accumulate_complete_and_oversized_lines(self):
        raw = self.line()
        self.path.write_bytes(raw + b"x" * 4200 + b"\n" + raw + raw[:-1])
        pread = os.pread

        def short_read(descriptor, count, offset):
            return pread(descriptor, min(count, 7), offset)

        writer, adapter = self.spool(), self.adapter()
        with patch.object(self.collector.os, "pread", side_effect=short_read):
            adapter.poll(writer, 1000)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "tool.start"])
        self.assertEqual(self.events()[1]["data"]["reason"], "line too long")
        self.assertEqual(writer.state["claude_hooks"][self.path.name]["offset"],
                         len(raw) * 2 + 4201)
        with self.path.open("ab") as stream:
            stream.write(b"\n")
        with patch.object(self.collector.os, "pread", side_effect=short_read):
            adapter.poll(writer, 1001)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "tool.start", "tool.start"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_separator_only_at_cap_releases_backlog_and_next_hook_arrives(self):
        hook = self.hook_module()
        raw, tail = self.line(), b'{"v":1,"kind":'
        self.path.write_bytes(raw + tail)
        writer, adapter = self.spool(), self.adapter()
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        with patch.object(hook, "MAX_FILE_BYTES", len(raw + tail) + 1):
            self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
        self.assertEqual(self.path.read_bytes(), raw + tail + b"\n")
        adapter.poll(writer, 1000)
        self.assertEqual(list(self.inbox.iterdir()), [])
        self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
        adapter.poll(writer, 1001)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "turn.stop"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_quiet_canonical_and_private_tails_retire_once_across_restart(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            for tail in (b'{"v":1,"kind":', self.line()[:-1], b"x" * 4200):
                with self.subTest(private=private, length=len(tail)):
                    before = len(self.events())
                    name = ".draining-0123456789abcdef-" + self.path.name if private else self.path.name
                    path = self.inbox / name
                    path.write_bytes(self.line() + tail)
                    self.clock.elapsed = 0
                    adapter.poll(writer, 1000)
                    self.clock.elapsed = 59
                    adapter.poll(writer, 1059)
                    self.assertTrue(path.exists())
                    self.assertEqual(len(self.events()), before + 1)
                    writer.close()
                    writer = self.spool()
                    adapter = self.adapter()
                    self.clock.elapsed = 60
                    adapter.poll(writer, 1060)
                    self.clock.elapsed = 120
                    adapter.poll(writer, 1120)
                    self.assertEqual([event["kind"] for event in self.events()[before:]],
                                     ["tool.start", "adapter.unsupported"])
                    reason = "line too long" if len(tail) > 4096 else "missing or mistyped field"
                    self.assertEqual(self.events()[-1]["data"], dict(adapter="claude-hook", reason=reason))
                    self.assertEqual(list(self.inbox.iterdir()), [])
                    self.assertEqual(json.loads((self.home / "state.json").read_text())["claude_hooks"], {})

    def test_quiet_tail_waits_for_writer_lock_and_resets_age_after_growth(self):
        self.path.write_bytes(self.line() + b'{"v":1,')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        descriptor = os.open(self.path, os.O_WRONLY | os.O_APPEND)
        try:
            self.collector.fcntl.flock(descriptor, self.collector.fcntl.LOCK_EX)
            self.clock.elapsed = 60
            adapter.poll(writer, 1060)
            self.assertEqual(len(self.events()), 1)
            self.assertTrue(self.path.exists())
            os.write(descriptor, b'"kind":')
        finally:
            os.close(descriptor)
        self.clock.elapsed = 61
        adapter.poll(writer, 1061)
        self.clock.elapsed = 120
        adapter.poll(writer, 1120)
        self.assertEqual(len(self.events()), 1)
        self.assertTrue(self.path.exists())
        self.clock.elapsed = 121
        adapter.poll(writer, 1121)
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start", "adapter.unsupported"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_tail_growth_before_exclusive_lock_is_drained_instead_of_discarded(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            with self.subTest(private=private):
                before = len(self.events())
                name = ".draining-0123456789abcdef-" + self.path.name if private else self.path.name
                path = self.inbox / name
                raw = self.line()
                path.write_bytes(raw[:-1])
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                flock = self.collector.fcntl.flock
                committed = []

                def complete_before_lock(descriptor, operation):
                    if operation == self.collector.fcntl.LOCK_EX | self.collector.fcntl.LOCK_NB and not committed:
                        committed.append(True)
                        with path.open("ab") as stream:
                            stream.write(b"\n" + raw.replace(b"use-1", b"use-2"))
                    return flock(descriptor, operation)

                with patch.object(self.collector.fcntl, "flock", side_effect=complete_before_lock):
                    self.clock.elapsed = 60
                    adapter.poll(writer, 1060)
                adapter.poll(writer, 1061)
                self.assertEqual([event["kind"] for event in self.events()[before:]], ["tool.start"] * 2)
                self.assertEqual([event["data"]["tool_use_id"] for event in self.events()[before:]],
                                 ["use-1", "use-2"])
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_quiet_tail_emit_failure_preserves_retry_checkpoint(self):
        self.path.write_bytes(self.line() + b'{"v":1,')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        with patch.object(writer, "emit", side_effect=OSError("synthetic spool failure")):
            self.clock.elapsed = 60
            adapter.poll(writer, 1060)
        self.assertEqual(len(self.events()), 1)
        self.assertEqual(len(list(self.inbox.iterdir())), 1)
        writer.close()
        writer = self.spool()
        adapter = self.adapter()
        self.clock.elapsed = 61
        adapter.poll(writer, 1061)
        self.clock.elapsed = 121
        adapter.poll(writer, 1121)
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start", "adapter.unsupported"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_quiet_anchor_moves_on_rename_without_restarting_adapter(self):
        self.path.write_bytes(self.line() + b'{"v":1,')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        self.clock.elapsed = 60
        with patch.object(writer, "emit", side_effect=OSError("synthetic spool failure")):
            adapter.poll(writer, 1060)
        private, = self.inbox.iterdir()
        self.assertTrue(private.name.startswith(".draining-"))
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start"])
        self.clock.elapsed = 61
        adapter.poll(writer, 1061)
        self.assertEqual([event["kind"] for event in self.events()], ["tool.start", "adapter.unsupported"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_tail_growth_during_quiet_check_restarts_wait_for_both_names(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            with self.subTest(private=private):
                before = len(self.events())
                name = ".draining-0123456789abcdef-" + self.path.name if private else self.path.name
                path = self.inbox / name
                path.write_bytes(self.line()[:-1])
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                flock = self.collector.fcntl.flock
                grown = []

                def grow_before_lock(descriptor, operation):
                    if operation == self.collector.fcntl.LOCK_EX | self.collector.fcntl.LOCK_NB and not grown:
                        grown.append(True)
                        with path.open("ab") as stream:
                            stream.write(b" ")
                    return flock(descriptor, operation)

                with patch.object(self.collector.fcntl, "flock", side_effect=grow_before_lock):
                    self.clock.elapsed = 60
                    adapter.poll(writer, 1060)
                self.assertTrue(path.exists())
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 61
                adapter.poll(writer, 1061)
                self.clock.elapsed = 120
                adapter.poll(writer, 1120)
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 121
                adapter.poll(writer, 1121)
                self.assertEqual([event["kind"] for event in self.events()[before:]], ["adapter.unsupported"])
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_quiet_tail_is_not_retired_if_a_writer_locks_after_the_read(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line() + b'{"v":1,')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        paused, release = threading.Event(), threading.Event()
        write, save = os.write, writer.save_state
        results = []
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()

        def run_hook():
            results.append(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}))

        thread = threading.Thread(target=run_hook)

        def pause_before_write(descriptor, raw):
            if threading.current_thread() is thread:
                paused.set()
                if not release.wait(5):
                    raise RuntimeError("synthetic writer wait expired")
            return write(descriptor, raw)

        def start_writer_before_retirement():
            if thread.ident is None:
                thread.start()
                self.assertTrue(paused.wait(5))
            save()

        with patch.object(hook.os, "write", side_effect=pause_before_write):
            with patch.object(writer, "save_state", side_effect=start_writer_before_retirement):
                try:
                    self.clock.elapsed = 60
                    adapter.poll(writer, 1060)
                    self.assertTrue(self.path.exists())
                    self.assertEqual(list(self.inbox.glob(".draining-*")), [])
                    self.assertEqual([event["kind"] for event in self.events()], ["tool.start"])
                finally:
                    release.set()
                    if thread.ident is not None:
                        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(results, [0])
        adapter.poll(writer, 1061)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "turn.stop"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_quiet_tail_rename_keeps_lock_until_canonical_name_changes(self):
        hook = self.hook_module()
        self.path.write_bytes(self.line() + b'{"v":1,')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        checked, release = threading.Event(), threading.Event()
        results, lock_outcomes = [], []
        flock, rename, write, drain = self.collector.fcntl.flock, os.rename, os.write, adapter._drain
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()

        def run_hook():
            results.append(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}))

        thread = threading.Thread(target=run_hook)

        def observe_hook_lock(descriptor, operation):
            if threading.current_thread() is thread and not checked.is_set():
                try:
                    result = flock(descriptor, operation)
                except BlockingIOError:
                    lock_outcomes.append("busy")
                    checked.set()
                    if not release.wait(5):
                        raise RuntimeError("synthetic lock wait expired")
                    raise
                lock_outcomes.append("acquired")
                return result  # Signal at write, after the canonical check.
            return flock(descriptor, operation)

        def pause_hook_write(descriptor, raw):
            if threading.current_thread() is thread:
                checked.set()
                if not release.wait(5):
                    raise RuntimeError("synthetic append wait expired")
            return write(descriptor, raw)

        def race_rename(*args, **kwargs):
            thread.start()
            self.assertTrue(checked.wait(5), "writer did not reach its first lock check")
            return rename(*args, **kwargs)

        def resume_after_size_snapshot(*args, **kwargs):
            if kwargs.get("torn"):
                # poll already sampled the retired size; a writer holding the
                # old inode would now add a separator beyond that snapshot.
                release.set()
                thread.join(5)
                self.assertFalse(thread.is_alive())
            return drain(*args, **kwargs)

        with patch.object(self.collector.fcntl, "flock", side_effect=observe_hook_lock):
            with patch.object(os, "write", side_effect=pause_hook_write):
                with patch.object(os, "rename", side_effect=race_rename):
                    with patch.object(adapter, "_drain", side_effect=resume_after_size_snapshot):
                        try:
                            self.clock.elapsed = 60
                            adapter.poll(writer, 1060)
                        finally:
                            release.set()
                            if thread.ident is not None:
                                thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(results, [0])
        for moment in (1061, 1062):
            adapter.poll(writer, moment)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["tool.start", "adapter.unsupported", "turn.stop"])
        self.assertEqual(lock_outcomes, ["busy"])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_quiet_age_uses_monotonic_time_despite_forward_and_backward_wall_steps(self):
        writer = self.spool()
        for private in (False, True):
            for step in (-3600, 3600):
                with self.subTest(private=private, step=step):
                    before = len(self.events())
                    path = self.inbox / ((".draining-0123456789abcdef-" if private else "") + self.path.name)
                    path.write_bytes(b'{"v":1,')
                    adapter = self.adapter()
                    self.clock.elapsed = 0
                    adapter.poll(writer, 10000)
                    self.clock.elapsed = 1
                    adapter.poll(writer, 10001 + step)
                    self.assertTrue(path.exists())
                    self.assertEqual(len(self.events()), before)
                    self.clock.elapsed = 59
                    adapter.poll(writer, 10059 + step)
                    self.assertTrue(path.exists())
                    self.clock.elapsed = 60
                    adapter.poll(writer, 10060 + step)
                    self.assertEqual([e["kind"] for e in self.events()[before:]], ["adapter.unsupported"])
                    self.assertEqual(list(self.inbox.iterdir()), [])

    def test_restart_restarts_quiet_window_without_trusting_persisted_wall_time(self):
        writer = self.spool()
        for private in (False, True):
            with self.subTest(private=private):
                adapter = self.adapter()
                before = len(self.events())
                path = self.inbox / ((".draining-0123456789abcdef-" if private else "") + self.path.name)
                path.write_bytes(b'{"v":1,')
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                self.clock.elapsed = 59
                adapter.poll(writer, 1059)
                writer.close()
                writer, adapter = self.spool(), self.adapter()
                # A new collector has a new monotonic anchor, independent of
                # both the persisted wall timestamp and the prior run's clock.
                self.clock.elapsed = 0
                adapter.poll(writer, 5000)
                self.assertTrue(path.exists())
                self.clock.elapsed = 59
                adapter.poll(writer, 5059)
                self.assertTrue(path.exists())
                self.clock.elapsed = 60
                adapter.poll(writer, 5060)
                self.assertEqual(len(self.events()), before + 1)
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_same_size_mtime_change_in_poll_restarts_quiet_window(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            with self.subTest(private=private):
                before = len(self.events())
                path = self.inbox / ((".draining-0123456789abcdef-" if private else "") + self.path.name)
                path.write_bytes(b'{"v":1,')
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                info = path.stat()
                os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns + 1000000))
                self.clock.elapsed = 60
                adapter.poll(writer, 1060)
                self.assertTrue(path.exists())
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 119
                adapter.poll(writer, 1119)
                self.assertTrue(path.exists())
                self.clock.elapsed = 120
                adapter.poll(writer, 1120)
                self.assertEqual(len(self.events()), before + 1)
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_size_growth_with_unchanged_mtime_restarts_quiet_window(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            with self.subTest(private=private):
                before = len(self.events())
                name = (".draining-0123456789abcdef-" if private else "") + self.path.name
                path = self.inbox / name
                path.write_bytes(b'{"v":1,')
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                info = path.stat()
                with path.open("ab") as stream:
                    stream.write(b" ")
                os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
                self.clock.elapsed = 60
                adapter.poll(writer, 1060)
                self.assertEqual(writer.state["claude_hooks"][name]["size"], info.st_size + 1)
                self.assertEqual(adapter.quiet_since[name], self.clock.mono())
                self.clock.elapsed = 119
                adapter.poll(writer, 1119)
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 120
                adapter.poll(writer, 1120)
                self.assertEqual(len(self.events()), before + 1)
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_size_growth_with_unchanged_mtime_during_lock_defers_retirement(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            with self.subTest(private=private):
                before = len(self.events())
                name = (".draining-0123456789abcdef-" if private else "") + self.path.name
                path = self.inbox / name
                path.write_bytes(b'{"v":1,')
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                flock, changed = self.collector.fcntl.flock, []

                def grow_before_lock(descriptor, operation):
                    if operation == self.collector.fcntl.LOCK_EX | self.collector.fcntl.LOCK_NB and not changed:
                        changed.append(True)
                        info = path.stat()
                        with path.open("ab") as stream:
                            stream.write(b" ")
                        os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
                    return flock(descriptor, operation)

                self.clock.elapsed = 60
                with patch.object(self.collector.fcntl, "flock", side_effect=grow_before_lock):
                    adapter.poll(writer, 1060)
                self.assertTrue(changed)
                self.assertTrue(path.exists())
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 61
                adapter.poll(writer, 1061)
                self.clock.elapsed = 120
                adapter.poll(writer, 1120)
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 121
                adapter.poll(writer, 1121)
                self.assertEqual(len(self.events()), before + 1)
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_same_size_mtime_change_during_exclusive_lock_defers_retirement(self):
        writer, adapter = self.spool(), self.adapter()
        for private in (False, True):
            with self.subTest(private=private):
                before = len(self.events())
                path = self.inbox / ((".draining-0123456789abcdef-" if private else "") + self.path.name)
                path.write_bytes(b'{"v":1,')
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                flock, changed = self.collector.fcntl.flock, []

                def touch_before_lock(descriptor, operation):
                    if operation == self.collector.fcntl.LOCK_EX | self.collector.fcntl.LOCK_NB and not changed:
                        changed.append(True)
                        info = path.stat()
                        os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns + 1000000))
                    return flock(descriptor, operation)

                self.clock.elapsed = 60
                with patch.object(self.collector.fcntl, "flock", side_effect=touch_before_lock):
                    adapter.poll(writer, 1060)
                self.assertTrue(path.exists())
                self.assertEqual(len(self.events()), before)
                self.clock.elapsed = 61
                adapter.poll(writer, 1061)
                self.clock.elapsed = 120
                adapter.poll(writer, 1120)
                self.assertTrue(path.exists())
                self.clock.elapsed = 121
                adapter.poll(writer, 1121)
                self.assertEqual(len(self.events()), before + 1)
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_torn_tail_checkpoint_survives_crash_after_emit_before_unlink(self):
        class Crash(BaseException):
            pass

        writer = self.spool()
        for private in (False, True):
            with self.subTest(private=private):
                adapter = self.adapter()
                before = len(self.events())
                path = self.inbox / ((".draining-0123456789abcdef-" if private else "") + self.path.name)
                tail = b'{"v":1, "content":"private-tail-marker"'
                path.write_bytes(tail)
                self.clock.elapsed = 0
                adapter.poll(writer, 1000)
                unlink, save, crashed = os.unlink, writer.save_state, []

                def crash_before_unlink(name, *args, **kwargs):
                    if str(name).startswith(".draining-"):
                        crashed.append(True)
                        raise Crash()
                    return unlink(name, *args, **kwargs)

                def save_before_crash_only():
                    if not crashed:
                        save()

                self.clock.elapsed = 60
                with patch.object(self.collector.os, "unlink", side_effect=crash_before_unlink):
                    with patch.object(writer, "save_state", side_effect=save_before_crash_only):
                        with self.assertRaises(Crash):
                            adapter.poll(writer, 1060)
                self.assertEqual([e["kind"] for e in self.events()[before:]], ["adapter.unsupported"])
                writer.close()
                writer, adapter = self.spool(), self.adapter()
                adapter.poll(writer, 1061)
                self.assertEqual([e["kind"] for e in self.events()[before:]], ["adapter.unsupported"])
                self.assertNotIn("private-tail-marker", json.dumps(self.events()))
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_clean_files_one_to_ten_bytes_under_cap_remain_identical(self):
        hook, writer, adapter = self.hook_module(), self.spool(), self.adapter()
        raw = self.line()
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        for remaining in range(1, 11):
            with self.subTest(remaining=remaining):
                self.path.write_bytes(raw)
                before = len(self.events())
                with patch.object(hook, "MAX_FILE_BYTES", len(raw) + remaining):
                    for _ in range(3):
                        self.assertEqual(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
                self.assertEqual(self.path.read_bytes(), raw)
                adapter.poll(writer, 1000)
                self.assertEqual([e["kind"] for e in self.events()[before:]], ["tool.start"])
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_torn_drain_stops_without_emitting_if_file_shrinks_to_offset(self):
        writer, adapter = self.spool(), self.adapter()
        raw = self.line()
        for offset in (0, len(raw)):
            with self.subTest(offset=offset):
                self.path.write_bytes(raw + b'{"v":1,')
                old_size = self.path.stat().st_size
                with self.path.open("r+b") as stream:
                    stream.truncate(offset)
                    state = {"offset": offset}
                    emit, attempts = writer.emit, []

                    def bounded_emit(*args, **kwargs):
                        attempts.append(True)
                        self.assertLess(len(attempts), 2, "torn drain repeatedly emitted without offset progress")
                        return emit(*args, **kwargs)

                    with patch.object(writer, "emit", side_effect=bounded_emit):
                        adapter._drain(writer, stream.fileno(), old_size, self.path.name, state, 1000, torn=True)
                self.assertEqual(self.events(), [])
                self.assertEqual(state["offset"], offset)

    def test_draining_emit_failure_restarts_at_the_last_committed_offset(self):
        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        rename, emit = os.rename, writer.emit
        calls = []

        def append_at_rename(source, target, *args, **kwargs):
            with self.path.open("ab") as stream:
                stream.write(self.line())
            return rename(source, target, *args, **kwargs)

        def fail_second(*args, **kwargs):
            calls.append(True)
            if len(calls) == 2:
                raise OSError("synthetic spool failure")
            return emit(*args, **kwargs)

        with patch.object(self.collector.os, "rename", side_effect=append_at_rename):
            with patch.object(writer, "emit", side_effect=fail_second):
                adapter.poll(writer, 1000)
        self.assertEqual(calls, [True, True])
        self.assertFalse(self.path.exists())
        self.assertEqual(len(list(self.inbox.glob(".draining-*"))), 1)
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual(len(self.events()), 2)
        self.assertEqual(list(self.inbox.glob(".draining-*")), [])

    def test_trailing_partial_bytes_after_rename_are_not_deleted(self):
        raw = self.line()
        self.path.write_bytes(raw)
        writer, adapter = self.spool(), self.adapter()
        rename = os.rename

        def append_partial(source, target, **kwargs):
            with self.path.open("ab") as stream:
                stream.write(raw[:-1])
            return rename(source, target, **kwargs)

        with patch.object(self.collector.os, "rename", side_effect=append_partial):
            adapter.poll(writer, 1000)
        private = list(self.inbox.glob(".draining-*"))
        self.assertEqual(len(private), 1)
        self.assertEqual(private[0].read_bytes(), raw + raw[:-1])
        self.assertEqual(len(self.events()), 1)
        writer.close()
        writer = self.spool()
        with private[0].open("ab") as stream:
            stream.write(b"\n")
        adapter.poll(writer, 1001)
        self.assertEqual(len(self.events()), 2)
        self.assertFalse(private[0].exists())

    def test_crash_after_rename_uses_private_checkpoint_without_replay(self):
        class Crash(BaseException):
            pass

        self.path.write_bytes(self.line())
        writer, adapter = self.spool(), self.adapter()
        rename, save = os.rename, writer.save_state
        crashed = []

        def crash_after_rename(source, target, **kwargs):
            rename(source, target, **kwargs)
            crashed.append(True)
            raise Crash()

        def save_before_crash_only():
            if not crashed:
                save()

        with patch.object(self.collector.os, "rename", side_effect=crash_after_rename):
            with patch.object(writer, "save_state", side_effect=save_before_crash_only):
                with self.assertRaises(Crash):
                    adapter.poll(writer, 1000)
        self.assertEqual(len(self.events()), 1)
        self.assertEqual(len(list(self.inbox.glob(".draining-*"))), 1)
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual(len(self.events()), 1)
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_session_must_match_canonical_and_draining_file_names(self):
        raw = json.loads(self.line())
        raw["data"]["session_id"] = "session-other"
        self.path.write_bytes(json.dumps(raw).encode() + b"\n")
        (self.inbox / ".draining-0123456789abcdef-claude-session-1.jsonl").write_bytes(
            json.dumps(raw).encode() + b"\n")
        self.adapter().poll(self.spool(), 1000)
        self.assertEqual([event["kind"] for event in self.events()], ["adapter.unsupported"] * 2)

    def test_short_write_rollback_then_valid_event_before_and_after_rename(self):
        hook = self.hook_module()
        writer, adapter = self.spool(), self.adapter()
        raw = self.line()
        write, truncate, rename = os.write, os.ftruncate, os.rename
        for after_rename in (False, True):
            with self.subTest(after_rename=after_rename):
                self.path.write_bytes(raw)
                paused, release = threading.Event(), threading.Event()
                rollback_sizes = []
                results = []
                payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()

                def run_hook():
                    results.append(hook.main(io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}))

                thread = threading.Thread(target=run_hook)

                def short_write(descriptor, content):
                    if threading.current_thread() is thread:
                        return write(descriptor, content[:13])
                    return write(descriptor, content)

                def paused_rollback(descriptor, size):
                    if threading.current_thread() is thread:
                        rollback_sizes.append(size)
                        paused.set()
                        if not release.wait(5):
                            raise RuntimeError("synthetic rollback wait expired")
                        truncate(descriptor, size)
                        # A valid next commit reuses the rolled-back offset, on
                        # either the canonical or the renamed inode.
                        write(descriptor, raw.replace(b"use-1", b"use-3"))
                        return
                    return truncate(descriptor, size)

                def start_writer():
                    thread.start()
                    self.assertTrue(paused.wait(5))

                def race_rename(source, target, **kwargs):
                    start_writer()
                    return rename(source, target, **kwargs)

                before = len(self.events())
                with patch.object(hook.os, "write", side_effect=short_write):
                    with patch.object(hook.os, "ftruncate", side_effect=paused_rollback):
                        try:
                            if after_rename:
                                with patch.object(self.collector.os, "rename", side_effect=race_rename):
                                    adapter.poll(writer, 1000)
                                self.assertEqual(len(self.events()), before + 1)
                            else:
                                start_writer()
                                adapter.poll(writer, 1000)
                                self.assertEqual(len(self.events()), before)
                        finally:
                            release.set()
                            if thread.ident is not None:
                                thread.join(5)
                            self.assertFalse(thread.is_alive())
                self.assertEqual(rollback_sizes, [len(raw)])
                self.assertEqual(results, [0])
                adapter.poll(writer, 1001)
                delivered = self.events()[before:]
                self.assertEqual([event["kind"] for event in delivered], ["tool.start"] * 2)
                self.assertEqual([event["data"]["tool_use_id"] for event in delivered], ["use-1", "use-3"])
                self.assertEqual(list(self.inbox.iterdir()), [])

    def test_real_parallel_hooks_deliver_exactly_once_during_frequent_retirement(self):
        self.check_parallel_hooks((2, 5))

    def test_real_fifty_way_hooks_deliver_exactly_once_during_frequent_retirement(self):
        self.check_parallel_hooks((50,))

    def check_parallel_hooks(self, concurrencies):
        writer, adapter = self.spool(), self.adapter()
        expected = {}

        def run_hook(session, identifier):
            payload = json.dumps(dict(hook_event_name="PreToolUse", session_id=session,
                                      tool_name="Read", tool_use_id=identifier)).encode()
            result = subprocess.run([sys.executable, "-I", str(ROOT / "skill/scripts/lab_hook.py")],
                                    input=payload, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    env={"LAB_COLLECTOR_HOME": str(self.home), "HOME": str(self.home)}, timeout=120)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

        for concurrency in concurrencies:
            for sessions in (1, 4):
                with self.subTest(concurrency=concurrency, sessions=sessions):
                    with ThreadPoolExecutor(max_workers=concurrency) as pool:
                        futures = []
                        for index in range(200):
                            identifier = "use-%s-%s-%s" % (concurrency, sessions, index)
                            session = "session-%s" % (index % sessions)
                            expected[identifier] = session
                            futures.append(pool.submit(run_hook, session, identifier))
                        while not all(future.done() for future in futures):
                            # Finite batches and each child's safety timeout bound
                            # the work; elapsed scheduler time is not correctness.
                            adapter.poll(writer, 1000)
                            time.sleep(0.002)
                        for future in futures:
                            future.result(timeout=120)
                    adapter.poll(writer, 1001)
                    events = self.events()
                    self.assertEqual(len(events), len(expected))
                    self.assertTrue(all(event["kind"] == "tool.start" for event in events))
                    self.assertEqual({event["data"]["tool_use_id"]: event["data"]["session_id"]
                                      for event in events}, expected)
                    for event in events:
                        identifier = event["data"]["tool_use_id"]
                        self.assertEqual(event["data"], dict(harness="claude", session_id=expected[identifier],
                                         hook_pid=os.getpid(), tool_name="Read", tool_use_id=identifier))
                    self.assertEqual(list(self.inbox.iterdir()), [])

    def test_offset_is_checkpointed_before_emit_and_rolled_back_after_failed_append(self):
        raw = self.line()
        self.path.write_bytes(raw * 2 + raw[:-1])
        writer, adapter = self.spool(), self.adapter()
        original = os.write
        checkpoints = []

        def fail_second(descriptor, content):
            saved = json.loads((self.home / "state.json").read_text())
            checkpoints.append(saved["claude_hooks"][self.path.name]["offset"])
            if len(checkpoints) == 2:
                raise OSError("synthetic spool failure")
            return original(descriptor, content)

        with patch.object(self.collector.os, "write", side_effect=fail_second):
            adapter.poll(writer, 1000)
        self.assertEqual(checkpoints, [len(raw), len(raw) * 2])
        self.assertEqual(writer.state["claude_hooks"][self.path.name]["offset"], len(raw))
        saved = json.loads((self.home / "state.json").read_text())
        self.assertEqual(saved["claude_hooks"][self.path.name]["offset"], len(raw))
        writer.close()
        writer = self.spool()
        self.adapter().poll(writer, 1001)
        self.assertEqual(len(self.events()), 2)

    def test_collector_revalidates_reference_recipient_and_all_hostile_metadata(self):
        from tests.test_hub_store_hooks import CASES as kinds
        for kind, fields in kinds.items():
            data = dict(harness="claude", session_id="session-1", hook_pid=101, **fields)
            for key in data:
                for bad in HOSTILE_METADATA:
                    with self.subTest(kind=kind, field=key, bad=bad):
                        with self.assertRaises(ValueError):
                            self.collector._hook_data(kind, dict(data, **{key: bad}))
            optional = {"agent_id", "tool_name", "teammate_name", "error_type"} - set(data)
            for key in optional:
                for bad in HOSTILE_METADATA:
                    self.assertNotIn(key, self.collector._hook_data(kind, dict(data, **{key: bad})))
            for key in ("agent_id", "role", "task_id", "parent"):
                for bad in HOSTILE_METADATA:
                    self.assertNotIn("lab", self.collector._hook_data(kind, dict(data, lab={key: bad})))
        for recipient in ("lane-2", "worker [3fa9c1]", "worker [ABCD0123456789ef]"):
            data = dict(harness="claude", session_id="session-1", hook_pid=101,
                        tool_use_id="use-1", recipient=recipient)
            self.assertEqual(self.collector._hook_data("message.send", data), data)
