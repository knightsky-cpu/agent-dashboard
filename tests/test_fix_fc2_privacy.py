"""FC2 spool-boundary privacy; invented metadata, no live readers or commands."""
import copy
import json
from unittest.mock import patch

from tests.test_account_info import load, reading, meter
from tests.test_collector_sampler import fake_probe
from tests.test_collector_spool import CollectorCase
from tests.test_collector_worktrees import data as worktrees


class PrivacyTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.writer = self.spool()
        names = patch.object(self.collector, "USER_NAMES", {"fixture-user"})
        names.start()
        self.addCleanup(names.stop)

    def events(self):
        return [json.loads(row) for path in sorted(self.writer.folder.glob("*.jsonl"))
                for row in path.read_bytes().splitlines()]

    def emit(self, kind, data, adapter="collector"):
        self.writer.emit(kind, data, 100, 1, adapter=adapter)
        return self.events()[-1]["data"]

    def assert_private_free(self, value):
        text = json.dumps(value)
        self.assertTrue("203.0.113.9" not in text, "address reached spool")
        self.assertTrue("fixture-user" not in text, "username reached spool")

    def test_f5_proc_fields_and_restored_exit_are_filtered(self):
        for kind in ("proc.start", "proc.exit"):
            for field in ("tool", "pid", "start"):
                for dirty in ("203.0.113.9", "fixture-user"):
                    data = dict(pid=4242, start=100, tool="codex", label="lane-1")
                    data[field] = dirty
                    with self.subTest(kind=kind, field=field, dirty=dirty):
                        before = self.snapshot()
                        with self.assertRaises(ValueError):
                            self.emit(kind, data)
                        self.assertEqual(self.snapshot(), before)
        self.writer.state["procs"] = {"4242:k1": dict(pid=4242, start="203.0.113.9",
            tool="fixture-user", label="lane-1")}
        self.writer.save_state()
        self.writer.close()
        self.writer = self.spool()
        self.collector.sample_once(self.writer, fake_probe(), False, lambda pid: None,
                                   lambda key: None, 100, 1)
        self.assert_private_free(self.events())

    def test_f5_restored_missing_or_mistyped_pid_cannot_crash_sampler(self):
        valid = dict(pid=4242, start=100, tool="codex", label="lane-1")
        entries = {"missing": dict(start=100, tool="codex", label="lane-1")}
        for index, pid in enumerate((None, True, "203.0.113.9", [], {}, 0, -1, 2147483648)):
            entries["invalid-%d" % index] = dict(valid, pid=pid)
        for index, start in enumerate((None, True, "203.0.113.9", [], {}, "not-a-number")):
            entries["bad-start-%d" % index] = dict(valid, start=start)
        for index, tool in enumerate((None, [], {}, "203.0.113.9", "fixture-user")):
            entries["bad-tool-%d" % index] = dict(valid, tool=tool)
        entries["good"] = valid
        self.writer.state["procs"] = entries
        self.writer.save_state()
        self.writer.close()
        self.writer = self.spool()
        probe = fake_probe([dict(tool="codex", label="lane-1", pids=[4242])])
        self.collector.sample_once(self.writer, probe, False, lambda pid: None,
                                   lambda key: None, 100, 1)
        self.assertEqual(self.writer.state["procs"], {"good": valid})

    def test_f6_direct_sessions_and_register_lifecycle_hide_user_names(self):
        for kind in ("session.start", "session.update", "session.end"):
            clean = self.emit(kind, dict(harness="claude", pid=4242, session_id="session-a",
                name="worker fixture-user", status="fixture-user"))
            self.assertEqual((clean["name"], clean["status"]), ("", ""))
        folder = self.home / "register"
        folder.mkdir()
        register = folder / "4242.json"
        value = dict(pid=4242, sessionId="session-a", name="fixture-user", status="worker fixture-user")
        register.write_text(json.dumps(value))
        poller = self.collector.ClaudeRegister(folder, mono=lambda: 1, start_key=lambda pid: "start-a")
        poller.poll(self.writer, 100)
        register.write_text(json.dumps(dict(value, name="worker fixture-user")))
        poller.poll(self.writer, 101)
        register.unlink()
        poller.poll(self.writer, 102)
        self.assertEqual([event["kind"] for event in self.events()][-3:],
                         ["session.start", "session.update", "session.end"])
        self.assert_private_free(self.events())

    def test_f7_probe_and_direct_worktree_branches_are_filtered_at_spool(self):
        probe = load("probe")
        for branch in ("fix/203.0.113.9", "feature/fixture-user/ready", "fixture-user"):
            with self.subTest(branch=branch), patch.object(probe, "_wt_read", return_value=("ref: refs/heads/" + branch, 50)), \
                    patch.object(probe, "sh", side_effect=AssertionError("real reader")):
                item = probe._wt_record(str(self.home / "lane-1"), str(self.home / "lane-1/.git"), "clone")
                self.assert_private_free(self.emit("git.worktrees", {"repos": [{"repo": "lab", "main_head": None, "worktrees": [item]}]}, "sampler"))
                data = worktrees()
                data["repos"][0]["worktrees"][0]["branch"] = branch
                self.assertEqual(self.emit("git.worktrees", data, "sampler")["repos"][0]["worktrees"][0]["branch"], "hidden")

    def test_f8_nested_host_sample_labels_states_and_keys_are_filtered(self):
        data = dict(procs=[dict(tool="codex", label="worker fixture-user", state="203.0.113.9"),
                                dict(tool="agy", label="203.0.113.9", state="fixture-user")],
                    sys={"203.0.113.9": "drop-with-value", "fixture-user": "drop-with-value",
                         "deep": ["path/fixture-user/leaf", {"label": "203.0.113.9"}]})
        clean = self.emit("host.sample", data)
        self.assertEqual(clean["procs"], [dict(tool="codex", label="codex", state=""),
                                         dict(tool="agy", label="agy", state="")])
        self.assertEqual(clean["sys"], {"deep": ["", {"label": ""}]})
        self.assert_private_free(clean)
        self.assertEqual(data["procs"][0]["label"], "worker fixture-user")

    def valid_events(self):
        session = dict(harness="claude", session_id="session-a", pid=4242, proc_start="start-a", kind="interactive",
                       entrypoint="cli", name="lane-1", status="idle", version="1.0")
        hook = dict(harness="claude", session_id="session-a", hook_pid=4242,
                    lab=dict(agent_id="agent-a", role="builder", task_id="task-a", parent="parent-a"))
        events = {
            "context.reading": dict(harness="claude", session_id="session-a", used_percent=25, window=200000),
            "handoff": dict(from_pid=4242, from_tool="codex", to="beta", label="lane-1"),
            "accounts.reading": reading(account=dict(state="signed_in", email_masked="u•••@e•••.com", plan="pro"), meters=[meter()]),
            "collector.start": dict(version="1", python="3.9", os="Linux"), "heartbeat": {},
            "git.worktrees": worktrees(),
            "host.sample": dict(procs=[dict(tool="codex", label="lane-1", state="idle")], sys={"name": "sample"}),
            "host.vitals": dict(v=1, gpu=dict(kind="none"), mem=dict(pressure="normal"), power=dict(source="package")),
            "proc.start": dict(pid=4242, start=100, tool="codex", label="lane-1"),
            "proc.exit": dict(pid=4242, start=100, tool="codex", label="lane-1"),
            "turn.start": dict(harness="codex", session_id="session-a", turn_id="turn-a"),
            "turn.end": dict(harness="codex", session_id="session-a", turn_id="turn-a", duration_ms=12),
            "token.usage": dict(harness="codex", session_id="session-a", total_tokens=12),
            "compaction": dict(harness="codex", session_id="session-a", window_number=1),
            "adapter.unsupported": dict(adapter="claude-register", reason="missing or mistyped field")}
        for kind in ("session.start", "session.update", "session.end"):
            events[kind] = dict(session)
        for kind in self.collector.HOOK_FIELDS:
            if kind == "compaction":
                continue
            fields = self.collector.HOOK_FIELDS[kind]
            values = {key: True if form == "bool" else "tool-a" for key, form in fields.items()}
            events[kind] = dict(hook, **values)
        self.assertEqual(set(events), set(self.collector.DATA_KEYS))
        return events

    def string_locations(self, value, path=()):
        if isinstance(value, str):
            yield path
        elif isinstance(value, dict):
            for key, item in value.items():
                yield from self.string_locations(item, path + (key,))
        elif isinstance(value, list):
            for index, item in enumerate(value):
                yield from self.string_locations(item, path + (index,))

    def test_every_kind_every_string_field_rejects_planted_private_metadata(self):
        for kind, good in self.valid_events().items():
            adapter = {"git.worktrees": "sampler", "handoff": "handoff", "context.reading": "context-statusline"}.get(kind, "collector")
            self.emit(kind, good, adapter)
            for path in self.string_locations(good):
                for dirty in ("203.0.113.9", "fixture-user"):
                    planted = copy.deepcopy(good)
                    parent = planted
                    for key in path[:-1]:
                        parent = parent[key]
                    parent[path[-1]] = dirty
                    with self.subTest(kind=kind, path=path, dirty=dirty):
                        before = len(self.events())
                        try:
                            self.emit(kind, planted, adapter)
                        except ValueError:
                            self.assertEqual(len(self.events()), before)
                        self.assert_private_free(self.events()[before:])

    def test_future_fields_and_keys_at_any_depth_are_filtered_for_every_kind(self):
        clean_data = self.collector._clean_data
        for kind, good in self.valid_events().items():
            adapter = {"git.worktrees": "sampler", "handoff": "handoff", "context.reading": "context-statusline"}.get(kind, "collector")
            extended = clean_data(kind, good, adapter=adapter)
            extended["future"] = [{"fixture-user": "drop-with-value", "203.0.113.9": "drop-with-value",
                                   "safe": ["fixture-user", "203.0.113.9"]}]
            with self.subTest(kind=kind), patch.object(self.collector, "_clean_data", return_value=extended):
                if kind in ("handoff", "context.reading"):
                    # These schemas reject unlisted fields, including after
                    # the privacy backstop. Future fields must refuse the event.
                    before = len(self.events())
                    with self.assertRaises(self.collector.EventRefused):
                        self.emit(kind, extended, adapter)
                    self.assertEqual(len(self.events()), before)
                    continue
                clean = self.emit(kind, extended, adapter)
                self.assertEqual(clean["future"], [{"safe": ["", ""]}])
                self.assert_private_free(clean)

    def test_mask_exception_is_exact_and_exempts_nothing_else(self):
        # Plant a username equal to the visible TLD. Only the masked email's
        # exact event/path is exempt, even for fields added in the future.
        clean_data = self.collector._clean_data
        with patch.object(self.collector, "USER_NAMES", {"com"}):
            for kind in ("accounts.reading", "host.sample"):
                data = (reading(account=dict(state="signed_in", email_masked="u•••@e•••.com"))
                        if kind == "accounts.reading" else {"account": {"email_masked": "u•••@e•••.com"}})
                expected = "u•••@e•••.com" if kind == "accounts.reading" else ""
                extended = clean_data(kind, data) if kind == "accounts.reading" else data
                extended["elsewhere"] = {"email_masked": "u•••@e•••.com"}
                with patch.object(self.collector, "_clean_data", return_value=extended):
                    clean = self.emit(kind, extended)
                self.assertEqual(clean["account"]["email_masked"], expected)
                self.assertEqual(clean["elsewhere"]["email_masked"], "")
            for mask in ("com", "com/203.0.113.9", "u•••@e•••.com/", "u•••@e•••.com\n"):
                data = reading(account=dict(state="signed_in", email_masked=mask))
                with patch.object(self.collector, "_clean_data", return_value=data):
                    self.assertEqual(self.emit("accounts.reading", data)["account"]["email_masked"], "")

    def test_name_boundaries_safe_substrings_and_safe_tool_fallback(self):
        data = {"sys": {"values": ["fixture-user", "worker fixture-user", "x/fixture-user/y", "fixture-user:idle",
                                    "pre_fixture-user_post", "prefixfixture-usersuffix"]},
                "procs": [dict(tool="fixture-user", label="203.0.113.9"),
                          dict(tool_name="Read", label="fixture-user")]}
        clean = self.emit("host.sample", data)
        self.assertEqual(clean["sys"]["values"], ["", "", "", "", "pre_fixture-user_post", "prefixfixture-usersuffix"])
        self.assertEqual(clean["procs"], [dict(tool="", label=""), dict(tool_name="Read", label="Read")])

    def test_vitals_equality_is_checked_before_privacy_can_repair(self):
        with self.assertRaises(ValueError):
            self.emit("host.vitals", dict(v=1, gpu=dict(kind="203.0.113.9")))
        self.assertEqual(self.events(), [])
