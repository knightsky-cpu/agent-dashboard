"""Independent hub validation of synthetic hook envelopes."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

from tests.test_lab_address import CONTENT, HOSTILE_METADATA
from tests.registry_isolation import isolated_registry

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
SHARED_CASES = {
    "tool.start": {"tool_name": "Read", "tool_use_id": "use-1"},
    "tool.end": {"tool_name": "Read", "tool_use_id": "use-1"},
    "subagent.start": {"agent_id": "child-1"},
    "subagent.stop": {"agent_id": "child-1"},
    "compaction": {"trigger": "manual"},
    "turn.stop": {},
}
SHARED_OPTIONAL = {
    "tool.end": {"ok": False},
    "subagent.start": {"agent_type": "builder", "parent": "parent-1"},
    "subagent.stop": {"agent_type": "builder", "parent": "parent-1"},
    "turn.stop": {"ok": False, "error_type": "ERROR"},
}


@isolated_registry
class HubHooksTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("synthetic_hub", ROOT / "skill/scripts/hub_store.py")
        self.hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hub)

    def data(self, kind):
        return dict(harness="claude", session_id="session-1", hook_pid=101, **CASES[kind])

    def test_agy_no_tool_call_outcome_survives_ingest(self):
        data = dict(harness="agy", session_id="session-1", hook_pid=101,
                    ok=True, error_type="NO_TOOL_CALL")
        result, stored = self.ingest_cases("agy-hook", [("turn.stop", data)])
        self.assertEqual(result, (1, 0, False))
        self.assertEqual([(event["kind"], event["data"]) for event in stored], [("turn.stop", data)])
        self.assertEqual(stored[0]["source"]["adapter"], "agy-hook")

    def test_shared_contract_accepts_minimum_and_only_typed_optional_fields(self):
        for harness in ("codex", "agy"):
            for kind, fields in SHARED_CASES.items():
                with self.subTest(harness=harness, kind=kind):
                    data = dict(harness=harness, session_id="session-1", hook_pid=101, **fields)
                    self.assertEqual(self.hub._data(kind, dict(data, **CONTENT)), data)
                    full = dict(data, **SHARED_OPTIONAL.get(kind, {}))
                    full["lab"] = dict(agent_id="lane-1", role="builder", task_id="task-1", parent="lead")
                    self.assertEqual(self.hub._data(kind, dict(full, **CONTENT)), full)
                    for key in data:
                        missing = dict(data)
                        missing.pop(key)
                        with self.assertRaises(ValueError, msg=(harness, kind, key)):
                            self.hub._data(kind, missing)
                    contaminated = dict(data, ok="true", agent_type="192.0.2.1", parent="10.0-0-1",
                        error_type="free_text", duration_ms=25, recipient="lane-2",
                        lab={"role": "192.0.2.1"})
                    self.assertEqual(self.hub._data(kind, contaminated), data)
                    for key in ("session_id", *fields):
                        if key == "trigger":
                            continue
                        with self.assertRaises(ValueError):
                            self.hub._data(kind, dict(data, **{key: "192.0.2.1"}))
            for kind in ("message.send", "approval.wait", "task.create", "task.done"):
                with self.assertRaises(ValueError):
                    self.hub._data(kind, dict(self.data(kind), harness=harness))

    def test_shared_adapter_unsupported_events_are_accepted(self):
        for adapter in ("codex-hook", "agy-hook"):
            cases = [("adapter.unsupported", dict(adapter=adapter, reason=reason))
                     for reason in ("line too long", "missing or mistyped field", "first line not session_meta")]
            with self.subTest(adapter=adapter):
                result, stored = self.ingest_cases(adapter, cases)
                self.assertEqual(result, (3, 0, False))
                self.assertEqual([(event["kind"], event["data"]) for event in stored], cases)
                self.assertTrue(all(event["source"] == dict(adapter=adapter, version="1") for event in stored))

    def ingest_cases(self, adapter, cases):
        with tempfile.TemporaryDirectory() as directory:
            store = self.hub.Store(Path(directory) / "hub.sqlite")
            try:
                header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                              first_seq=1, last_seq=len(cases), now=1000.0)
                rows = [json.dumps(dict(v=1, kind=kind, host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=999.0, mono=50.0, provenance="observed",
                    source=dict(adapter=adapter, version="1"), data=data))
                    for seq, (kind, data) in enumerate(cases, 1)]
                result = store.ingest("alpha", header, rows, 0, 1000.0)
                return result, store.events_since(0, 100)
            finally:
                store.db.close()

    def test_shared_hook_sources_refuse_nonshared_kinds_at_ingest(self):
        for harness in ("codex", "agy"):
            cases = [("session.start", dict(harness=harness, session_id="session-1", version="1")),
                     ("turn.start", dict(harness=harness, session_id="session-1", turn_id="turn-1")),
                     ("token.usage", dict(harness=harness, session_id="session-1", total_tokens=10)),
                     ("heartbeat", dict(harness=harness))]
            with self.subTest(harness=harness):
                result, stored = self.ingest_cases(harness + "-hook", cases)
                self.assertEqual(result, (0, 4, False))
                self.assertEqual(stored, [])

    def test_shared_hook_sources_cannot_claim_another_harness_at_ingest(self):
        for harness in ("codex", "agy"):
            good = dict(harness=harness, session_id="session-1", hook_pid=101, trigger="auto")
            other = "agy" if harness == "codex" else "codex"
            cases = [("compaction", dict(good, window_number=2)),
                     ("compaction", dict(harness="codex", session_id="../bad", window_number=2)),
                     ("tool.start", dict(harness=other, session_id="session-1", hook_pid=101,
                                         tool_name="Read", tool_use_id="use-1"))]
            with self.subTest(harness=harness):
                result, stored = self.ingest_cases(harness + "-hook", cases)
                self.assertEqual(result, (1, 2, False))
                self.assertEqual([(event["kind"], event["data"]) for event in stored], [("compaction", good)])

    def test_shared_non_subagent_metadata_drops_agent_id_at_ingest(self):
        for harness in ("codex", "agy"):
            cases, expected = [], []
            for kind, fields in SHARED_CASES.items():
                data = dict(harness=harness, session_id="session-1", hook_pid=101, **fields)
                data["lab"] = dict(agent_id="lane-1")
                expected.append((kind, data))
                contaminated = dict(data)
                if not kind.startswith("subagent."):
                    contaminated["agent_id"] = "untrusted-1"
                cases.append((kind, contaminated))
            with self.subTest(harness=harness):
                result, stored = self.ingest_cases(harness + "-hook", cases)
                self.assertEqual(result, (6, 0, False))
                self.assertEqual([(event["kind"], event["data"]) for event in stored], expected)
        trusted = dict(self.data("tool.start"), agent_id="agent-1")
        result, stored = self.ingest_cases("claude-hook", [("tool.start", trusted)])
        self.assertEqual(result, (1, 0, False))
        self.assertEqual(stored[0]["data"], trusted)

    def test_shared_compaction_source_cannot_bypass_hook_validation_as_a_rollout(self):
        with tempfile.TemporaryDirectory() as directory:
            store = self.hub.Store(Path(directory) / "hub.sqlite")
            self.addCleanup(store.db.close)
            header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                          first_seq=1, last_seq=3, now=1000.0)
            good = dict(harness="codex", session_id="session-1", hook_pid=101, trigger="auto")
            rows = []
            for seq, data in enumerate((dict(good, window_number=2),
                dict(harness="codex", session_id="../bad", window_number=2),
                dict(good, harness="agy")), 1):
                rows.append(json.dumps(dict(v=1, kind="compaction", host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=999.0, mono=50.0, provenance="observed",
                    source=dict(adapter="codex-hook", version="1"), data=data)))
            self.assertEqual(store.ingest("alpha", header, rows, 0, 1000.0), (1, 2, False))
            self.assertEqual(store.events_since(0, 10)[0]["data"], good)

    def test_codex_missing_stop_or_untyped_outcome_never_implies_success(self):
        with tempfile.TemporaryDirectory() as directory:
            store = self.hub.Store(Path(directory) / "hub.sqlite")
            self.addCleanup(store.db.close)
            header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                          first_seq=1, last_seq=2, now=1000.0)
            events = []
            for seq, kind in enumerate(("tool.start", "tool.end"), 1):
                data = dict(harness="codex", session_id="session-1", hook_pid=101, **SHARED_CASES[kind])
                events.append(json.dumps(dict(v=1, kind=kind, host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=999.0, mono=50.0, provenance="observed",
                    source=dict(adapter="codex-hook", version="1"), data=data)))
            self.assertEqual(store.ingest("alpha", header, events, 0, 1000.0), (2, 0, False))
            stored = store.events_since(0, 20)
            self.assertEqual([event["kind"] for event in stored], ["tool.start", "tool.end"])
            self.assertTrue(all("ok" not in event["data"] for event in stored))
            stop = dict(harness="codex", session_id="session-1", hook_pid=101)
            self.assertEqual(self.hub._data("turn.stop", stop), stop)
            self.assertEqual(self.hub._data("turn.stop", dict(stop, ok="true", error_type="guessed")), stop)
            self.assertEqual(self.hub._data("turn.stop", dict(stop, ok=True)), dict(stop, ok=True))

    def layers(self):
        modules = [self.hub]
        for name in ("lab_hook", "collector"):
            spec = importlib.util.spec_from_file_location("synthetic_" + name, ROOT / "skill/scripts" / (name + ".py"))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            modules.append(module)
        return modules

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
