"""Independent hub validation of synthetic hook envelopes."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

from tests.test_lab_hook import CONTENT, HOSTILE_METADATA, PLAIN_METADATA

ROOT = Path(__file__).resolve().parents[1]
CASES = {
    "tool.start": {"tool_name": "Read", "tool_use_id": "use-1"},
    "tool.end": {"tool_name": "Read", "tool_use_id": "use-1", "ok": True},
    "subagent.start": {"agent_id": "agent-1", "agent_type": "builder"},
    "subagent.stop": {"agent_id": "agent-1", "agent_type": "builder"},
    "message.send": {"tool_use_id": "use-1", "recipient": "lane-2"},
    "approval.wait": {},
    "task.create": {"task_id": "task-1"},
    "task.done": {"task_id": "task-1"},
    "turn.stop": {"ok": False},
    "compaction": {"trigger": "auto"},
}


class HubHooksTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("synthetic_hub", ROOT / "skill/scripts/hub_store.py")
        self.hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hub)

    def data(self, kind):
        return dict(harness="claude", session_id="session-1", hook_pid=101, **CASES[kind])

    def test_address_rule_matches_all_layers_and_preserves_plain_metadata(self):
        modules = [self.hub]
        for name in ("lab_hook", "collector"):
            spec = importlib.util.spec_from_file_location("synthetic_" + name, ROOT / "skill/scripts" / (name + ".py"))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            modules.append(module)
        for module in modules:
            with self.subTest(layer=module.__name__):
                # The outer text patterns reject emails and URLs independently.
                self.assertEqual([value for value in HOSTILE_METADATA
                    if value not in ("user@example.invalid", "https://example.invalid")
                    and module._address_free(value)], [])
            for value in (*PLAIN_METADATA, "worker [3fa9c1]", "worker [aabbccddeeff]"):
                with self.subTest(layer=module.__name__, accepted=value):
                    self.assertTrue(module._address_free(value))
        for value in PLAIN_METADATA:
            data = dict(self.data("task.create"), session_id=value, agent_id=value,
                        task_id=value, teammate_name=value,
                        lab=dict(agent_id=value, role=value, task_id=value, parent=value))
            self.assertEqual(self.hub._data("task.create", data), data)
            self.assertEqual(modules[2]._hook_data("task.create", data), data)
        for value in ("worker [3fa9c1]", "worker [aabbccddeeff]", "worker [ABCD0123456789ef]"):
            data = dict(self.data("message.send"), recipient=value)
            self.assertEqual(self.hub._data("message.send", data), data)
            self.assertEqual(modules[2]._hook_data("message.send", data), data)

    def test_each_kind_has_required_typed_fields_and_drops_content(self):
        for kind in CASES:
            with self.subTest(kind=kind):
                data = self.data(kind)
                contaminated = dict(data, **CONTENT)
                contaminated["lab"] = dict(agent_id="lane-1", role="builder", task_id="task-1", parent="lead", **CONTENT)
                clean = self.hub._data(kind, contaminated)
                self.assertEqual(clean, dict(data, lab=dict(agent_id="lane-1", role="builder", task_id="task-1", parent="lead")))
                for key in data:
                    missing = dict(data)
                    missing.pop(key)
                    with self.assertRaises(ValueError, msg=(kind, key)):
                        self.hub._data(kind, missing)
                    for bad in (None, [], True if key != "ok" else 1, "../bad", "x\ny", "x" * 201):
                        with self.assertRaises(ValueError, msg=(kind, key, bad)):
                            self.hub._data(kind, dict(data, **{key: bad}))

    def test_optional_fields_are_validated_without_leaking(self):
        data = dict(self.data("tool.end"), duration_ms=25.5, agent_id="agent-1")
        self.assertEqual(self.hub._data("tool.end", data), data)
        for bad in (True, -1, float("inf"), 86400001, "1"):
            clean = self.hub._data("tool.end", dict(data, duration_ms=bad, agent_id="../bad", lab={"parent": "../bad"}))
            self.assertNotIn("duration_ms", clean)
            self.assertNotIn("agent_id", clean)
            self.assertNotIn("lab", clean)
        self.assertEqual(self.hub._data("compaction", dict(harness="codex", session_id="synthetic", window_number=2)),
                         dict(harness="codex", session_id="synthetic", window_number=2))

    def test_message_reference_shapes_are_accepted_and_other_shapes_rejected(self):
        for recipient in ("lane-2", "worker [3fa9c1]", "worker [ABCD0123456789ef]"):
            data = dict(self.data("message.send"), recipient=recipient)
            self.assertEqual(self.hub._data("message.send", data), data)
        for bad in (*HOSTILE_METADATA, "worker [abc]", "worker [nohex]", "192.0.2.1 [abcd]",
                    "worker [1234567890abcdef0]", "x" * 65):
            with self.assertRaises(ValueError, msg=bad):
                self.hub._data("message.send", dict(self.data("message.send"), recipient=bad))

    def test_hostile_metadata_rejected_in_every_required_optional_and_lab_field(self):
        optional = {"tool.end": {"duration_ms": 1}, "approval.wait": {"tool_name": "Read"},
                    "task.create": {"teammate_name": "lane-1"},
                    "task.done": {"teammate_name": "lane-1"}, "turn.stop": {"error_type": "error"}}
        for kind in CASES:
            data = self.data(kind)
            for key in data:
                for bad in HOSTILE_METADATA:
                    with self.subTest(kind=kind, field=key, bad=bad):
                        with self.assertRaises(ValueError):
                            self.hub._data(kind, dict(data, **{key: bad}))
            for key in dict(optional.get(kind, {}), agent_id="agent-1"):
                if key in data:
                    continue
                for bad in HOSTILE_METADATA:
                    self.assertNotIn(key, self.hub._data(kind, dict(data, **{key: bad})))
            for key in ("agent_id", "role", "task_id", "parent"):
                for bad in HOSTILE_METADATA:
                    self.assertNotIn("lab", self.hub._data(kind, dict(data, lab={key: bad})))

    def test_ingest_accepts_all_hook_kinds_and_adapter(self):
        with tempfile.TemporaryDirectory() as directory:
            store = self.hub.Store(Path(directory) / "hub.sqlite")
            self.addCleanup(store.db.close)
            header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1", first_seq=1,
                          last_seq=len(CASES) + 1, now=1000.0)
            events = []
            cases = dict(CASES, **{"adapter.unsupported": {"adapter": "claude-hook", "reason": "line too long"}})
            for seq, kind in enumerate(cases, 1):
                data = cases[kind] if kind == "adapter.unsupported" else self.data(kind)
                events.append(json.dumps(dict(v=1, kind=kind, host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=999.0, mono=50.0, provenance="observed",
                    source=dict(adapter="claude-hook", version="1"), data=dict(data, **CONTENT))))
            self.assertEqual(store.ingest("alpha", header, events, 0, 1000.0), (11, 0, False))
            bodies = [json.loads(row[0]) for row in store.db.execute("SELECT body FROM events ORDER BY id")]
            self.assertEqual([body["kind"] for body in bodies], list(cases))
            self.assertNotIn("private-", json.dumps(bodies))
