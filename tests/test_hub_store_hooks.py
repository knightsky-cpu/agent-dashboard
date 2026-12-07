"""Independent hub validation of synthetic hook envelopes."""
import ast
import importlib.util
import json
from pathlib import Path
import tempfile
import time
import unittest

from tests.test_lab_hook import (CONTENT, HOSTILE_METADATA, PLAIN_METADATA,
                                 EVIDENCE_ADDRESSES, HOSTNAME_ADDRESSES, HOSTNAME_NEIGHBOURS,
                                 MULTIRUN_ADDRESSES, TRAILING_ADDRESSES, PORT_ADDRESSES, K1K_BENIGN,
                                 generated_address_matrix)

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

    def layers(self):
        modules = [self.hub]
        for name in ("lab_hook", "collector"):
            spec = importlib.util.spec_from_file_location("synthetic_" + name, ROOT / "skill/scripts" / (name + ".py"))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            modules.append(module)
        return modules

    def test_seeded_hostile_and_benign_address_matrices_at_every_layer(self):
        hostile, benign = generated_address_matrix()
        self.assertGreaterEqual(len(hostile), 5000)
        self.assertGreaterEqual(len(benign), 2000)
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                accepted = [value for value in hostile if module._address_free(value)]
                refused = [value for value in benign if not module._address_free(value)]
                # Report a count and examples rather than constructing a large
                # unittest diff when a privacy mutant admits thousands.
                self.assertEqual(len(accepted), 0, accepted[:8])
                self.assertEqual(len(refused), 0, refused[:8])

    def test_all_review_address_examples_and_kept_forms_at_every_layer(self):
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                self.assertEqual([value for value in EVIDENCE_ADDRESSES if module._address_free(value)], [])
                for value in (*EVIDENCE_ADDRESSES, ""):
                    if hasattr(module, "_metadata"):
                        self.assertIsNone(module._metadata(dict(hook_event_name="TaskCreated",
                            session_id="session-1", task_id=value), {}))
                        self.assertFalse(module._recipient(value))
                    else:
                        with self.assertRaises(ValueError, msg=value):
                            clean = module._hook_data if hasattr(module, "_hook_data") else module._data
                            clean("task.create", dict(self.data("task.create"), task_id=value))
                for value in (*PLAIN_METADATA, "worker [3fa9c1]", "worker [0123456789ab]"):
                    self.assertTrue(module._address_free(value), value)

    def test_address_implementations_have_identical_ast(self):
        trees = []
        for name in ("lab_hook", "collector", "hub_store"):
            module = ast.parse((ROOT / "skill/scripts" / (name + ".py")).read_text())
            trees.append(ast.dump(next(node for node in module.body
                if isinstance(node, ast.FunctionDef) and node.name == "_address_free")))
        self.assertEqual(trees, [trees[0]] * 3)

    def test_hostname_address_forms_and_numeric_near_misses_at_every_layer(self):
        hostile = ("ip-192-0-2-1", "192_0_2_1", "192-0-2-1", "host_0_0_0_0",
                   "node1-10-0-0-5", "node1_10_0_0_5", "ec2-192-0-2-1",
                   "ipv4-192-0-2-1", "host1-192-0-2-1", "vm0_192_0_2_1",
                   "v4-10-0-0-1x", "192-0-2-1-2a", "192-0-2-1-1st", "10-0-0-1-2host",
                   "ip-255-255-255-255", "192-0_2-1", "255_255_255_255",
                   "2001-db8--1.ipv6-literal.net", "fe80--1s4.ipv6-literal.net",
                   "IPV6-LITERAL", "prefixipv6-literalsuffix") + HOSTNAME_ADDRESSES
        benign = ("release-1-2-3-4-5", "1_2_3_4_5", "192-0-2", "192_0_2",
                  "ip-256-0-2-1", "ip-192-256-2-1", "192_0_256_1", "192_0_2_256",
                  "1192-0-2-1", "192-0-2-1256", "ip1192-0-2-1", "192-0-2-1256x",
                  "lane-2", "v1.2:x", "v1-2-3")
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                self.assertEqual([value for value in hostile if module._address_free(value)], [])
                self.assertEqual([value for value in benign if not module._address_free(value)], [])

    def test_hostname_neighbour_matrix_at_every_layer(self):
        self.assertEqual({case[0] for case in HOSTNAME_NEIGHBOURS},
                         set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.: -_"))
        self.assertEqual(len(HOSTNAME_NEIGHBOURS), 67 * 2 * 3 * 3)
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                wrong = [case for case in HOSTNAME_NEIGHBOURS
                         if module._address_free(case[-1]) == case[-2]]
                self.assertEqual(len(wrong), 0, wrong[:8])
                # A reference suffix cannot disguise the same hostile recipient.
                check = module._recipient if hasattr(module, "_recipient") else (
                    lambda value: module._hook_check(value, "recipient"))
                self.assertEqual([case[-1] for case in HOSTNAME_NEIGHBOURS
                                  if case[-2] and check(case[-1] + " [abcd]")], [])

    def assert_hostname_forms(self, hostile, benign=()):
        for module in self.layers():
            checks = {"address": module._address_free}
            for form in ("id", "name", "recipient", "error"):
                if hasattr(module, "_text"):
                    pattern = {"id": r"[A-Za-z0-9._:-]{1,128}", "name": r"[A-Za-z0-9 ._:-]{1,64}",
                               "recipient": r"[A-Za-z0-9._:-]{1,64}(?: \[[A-Fa-f0-9]{4,16}\])?",
                               "error": r"[A-Za-z0-9_-]{1,64}"}[form]
                    checks[form] = lambda value, pattern=pattern: module._text(value, pattern)
                else:
                    checks[form] = lambda value, form=form: module._hook_check(value, form)
            for form, check in checks.items():
                with self.subTest(layer=module.__name__, form=form):
                    self.assertEqual([value for value in hostile if check(value)], [])
                    # All benign controls use characters allowed by every form.
                    self.assertEqual([value for value in benign if not check(value)], [])
            check = checks["recipient"]
            with self.subTest(layer=module.__name__, form="recipient reference"):
                self.assertEqual([value for value in hostile if check(value + " [abcd]")], [])

    def test_every_numeric_run_is_scanned_at_every_layer(self):
        self.assert_hostname_forms(MULTIRUN_ADDRESSES)

    def test_left_edge_uses_trailing_digits_at_every_layer(self):
        self.assert_hostname_forms(TRAILING_ADDRESSES, ("1lan-192-0-2", "p2a-1-2-3", "v1a-2-3-4"))

    def test_above_octet_numbers_split_runs_at_every_layer(self):
        self.assert_hostname_forms(PORT_ADDRESSES, K1K_BENIGN)

    def assert_allowed_task_labels(self, labels):
        for module in self.layers():
            for value in labels:
                with self.subTest(layer=module.__name__, value=value):
                    self.assertTrue(module._address_free(value))
                    data = dict(self.data("task.create"), task_id=value,
                                teammate_name=value, lab={"agent_id": value})
                    message = dict(self.data("message.send"), recipient=value)
                    if hasattr(module, "_metadata"):
                        event = module._metadata(dict(hook_event_name="TaskCreated",
                            session_id="session-1", task_id=value, teammate_name=value),
                            {"LAB_AGENT_ID": value})
                        self.assertEqual(event["data"]["task_id"], value)
                        self.assertEqual(event["data"]["teammate_name"], value)
                        self.assertEqual(event["data"]["lab"], {"agent_id": value})
                        event = module._metadata(dict(hook_event_name="PreToolUse",
                            session_id="session-1", tool_name="SendMessage",
                            tool_use_id="use-1", tool_input={"to": value}), {})
                        self.assertEqual(event["kind"], "message.send")
                        self.assertEqual(event["data"]["recipient"], value)
                    else:
                        clean = module._hook_data if hasattr(module, "_hook_data") else module._data
                        self.assertEqual(clean("task.create", data), data)
                        self.assertEqual(clean("message.send", message), message)

    def test_glued_left_edge_256_labels_remain_allowed_at_every_layer(self):
        # Whole-token 256 controls end the run before the glued-edge bound.
        self.assert_allowed_task_labels(("sha256-1-2-3", "ip256-0-2-1"))

    def test_glued_right_edge_256_labels_remain_allowed_at_every_layer(self):
        self.assert_allowed_task_labels(("192-0-2-256x", "1-2-3-256.lan"))

    def test_glued_edges_at_255_remain_refused_at_every_layer(self):
        self.assert_hostname_forms(("ip255-0-2-1", "192-0-2-255x"))

    def test_four_low_parts_after_large_token_remain_refused_at_every_layer(self):
        # These ordinary labels fail closed under the approved privacy rule.
        self.assert_hostname_forms(("2026-12-07-10-30", "pr-1024-1-2-3-4"))

    def test_five_low_parts_with_reference_remain_refused_at_every_layer(self):
        self.assert_hostname_forms(("release-1-2-3-4-5 [3fa9c1]",))

    def test_address_worst_case_128_char_values_under_two_ms(self):
        # Dense separators, oversized groups and almost-addresses force full
        # rejection scans; process time excludes unrelated scheduler stalls.
        values = (":" * 128, ":." * 64, "a." * 64, "abcd:" * 25 + "abc",
                  "a:b:c:d:e" + ":" * 119, "abcde:" * 21 + "ab",
                  "aabb.ccd.eeff." * 9 + "xx", "f" * 128)
        for module in self.layers():
            for value in values:
                self.assertLessEqual(len(value), 128)
                started = time.process_time()
                for _ in range(20):
                    module._address_free(value)
                self.assertLess((time.process_time() - started) / 20, 0.002,
                                (module.__name__, value))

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
