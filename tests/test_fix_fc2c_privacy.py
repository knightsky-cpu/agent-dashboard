"""FC2c emit/pull/ingest guard, using invented data and no live readers."""
import copy
import io
import json
import os
from pathlib import Path
import subprocess
from unittest.mock import patch

from tests import test_fix_fc2_privacy as fixtures
from tests.test_account_info import load
from tests.test_collector_spool import CollectorCase
from tests.test_collector_worktrees import data as worktrees


class RoundTripTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        self.hub = load("hub_store")
        self.store = self.hub.Store(self.home / "hub.sqlite")
        self.addCleanup(self.store.db.close)
        names = patch.object(self.collector, "USER_NAMES", {"alice", "fixture-user"})
        names.start()
        self.addCleanup(names.stop)
        for name in ("run", "Popen"):
            guard = patch.object(subprocess, name, side_effect=AssertionError("no live command"))
            guard.start()
            self.addCleanup(guard.stop)

    def round_trip(self, kind, data, adapter="collector", private=None):
        before, sequence = self.snapshot(), self.writer.state["host_seq"]
        try:
            self.writer.emit(kind, data, 100, 1, adapter=adapter)
        except ValueError:
            self.assertEqual(self.writer.state["host_seq"], sequence)
            self.assertEqual(self.snapshot(), before)
            return None
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read %d" % sequence,
                         self.home, out, err, 100), 0)
        self.assertEqual(err.getvalue(), "")
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(self.store.ingest("alpha", json.loads(lines[0]), lines[1:], sequence, 100),
                         (1, 0, False), "emit wrote an event the hub rejects")
        stored = {table: [dict(row) for row in self.store.db.execute("SELECT * FROM " + table)]
                  for table in ("events", "hosts", "latest_accounts", "latest_deploy")}
        if private is not None:
            for text in (out.getvalue(), json.dumps(stored)):
                self.assertNotIn(private.casefold(), text.casefold())
        return json.loads(lines[1])["data"]

    def test_round_trip_privacy_guard_reads_latest_deploy(self):
        self.store.db.execute("INSERT INTO latest_deploy (host_id, component, host_seq, body) "
                              "VALUES (?, ?, ?, ?)",
                              ("alpha", "claude", 0, json.dumps({"version": "fixture-user"})))
        with self.assertRaises(AssertionError):
            self.round_trip("heartbeat", {}, private="fixture-user")

    def test_item1_private_repo_and_worktree_drop_but_clean_inventory_survives(self):
        good = worktrees()["repos"][0]
        for private in ("alice", "ALICE", "203.0.113.9"):
            for field in ("repo", "name", "branch"):
                with self.subTest(private=private, field=field):
                    other = copy.deepcopy(good)
                    other["repo"] = "other"
                    item = other["worktrees"][0]
                    item.update(id="b" * 12, name="lane-y", branch="main")
                    if field == "repo":
                        other["repo"] = private + "-dotfiles"
                    elif field == "name":
                        item["name"] = private + "-work"
                        other["worktrees"].append(dict(good["worktrees"][0], id="c" * 12))
                    else:
                        item["branch"] = "feature/" + private + "/wip"
                    result = self.round_trip("git.worktrees", {"repos": [good, other]}, "sampler", private)
                    self.assertIsNotNone(result)
                    self.assertEqual(result["repos"][0], good)
                    if field == "repo":
                        self.assertEqual(result, {"repos": [good]})
                    elif field == "name":
                        self.assertEqual(result["repos"][1]["worktrees"],
                                         [dict(good["worktrees"][0], id="c" * 12)])
                    else:
                        self.assertEqual(result["repos"][1]["worktrees"][0]["branch"], "hidden")

    def valid_cases(self):
        events = fixtures.PrivacyTests.valid_events(self)
        for kind, data in events.items():
            if kind == "collector.start":
                data["version"] = "012345abcdef"
            if kind == "accounts.reading":
                data["account"]["email_masked"] = "u•••@e•••.invalid"
            yield kind, data, {"git.worktrees": "sampler", "handoff": "handoff", "context.reading": "context-statusline"}.get(kind, "collector")
        # Cover the alternate schemas selected by harness/adapter as well.
        yield "session.start", dict(harness="codex", session_id="session-b", version="1.0"), "codex-rollout"
        for kind in self.collector.HOOK_FIELDS:
            if kind == "compaction":
                yield kind, dict(harness="claude", session_id="session-a", hook_pid=4242,
                                 trigger="auto"), "claude-hook"
        for harness in ("codex", "agy"):
            for kind, fields in self.collector.SHARED_HOOK_FIELDS.items():
                data = dict(harness=harness, session_id="session-a", hook_pid=4242)
                data.update({key: "auto" if form == "trigger" else "tool-a"
                             for key, form in fields.items()})
                for key, form in self.collector.SHARED_HOOK_OPTIONAL.get(kind, {}).items():
                    data[key] = True if form == "bool" else "ERROR" if form == "outcome" else "tool-a"
                yield kind, data, harness + "-hook"

    def test_item2_required_private_metadata_is_refused_without_a_sequence(self):
        cases = list(self.valid_cases())
        for kind, field in (("collector.start", "os"), ("proc.start", "tool"),
                            ("proc.exit", "tool"), ("adapter.unsupported", "adapter"),
                            ("tool.start", "session_id"), ("tool.end", "tool_use_id"),
                            ("subagent.start", "agent_id"), ("subagent.stop", "agent_type"),
                            ("message.send", "recipient"), ("approval.wait", "session_id"),
                            ("task.create", "task_id"), ("task.done", "task_id"),
                            ("turn.stop", "session_id")):
            data, adapter = next((copy.deepcopy(data), adapter) for event, data, adapter in cases if event == kind)
            data[field] = "Alice"
            with self.subTest(kind=kind, field=field):
                self.assertIsNone(self.round_trip(kind, data, adapter, "Alice"))

    def locations(self, value, path=()):
        if isinstance(value, str):
            yield path, False
        elif isinstance(value, dict):
            for key, item in value.items():
                yield path + (key,), True
                yield from self.locations(item, path + (key,))
        elif isinstance(value, list):
            for index, item in enumerate(value):
                yield from self.locations(item, path + (index,))

    def test_item3_every_kind_each_string_and_key_refuses_or_ingests_without_private_value(self):
        cases = list(self.valid_cases())
        self.assertEqual({kind for kind, _, _ in cases}, set(self.collector.DATA_KEYS))
        for kind, good, adapter in cases:
            with self.subTest(kind=kind, adapter=adapter, baseline=True):
                self.assertIsNotNone(self.round_trip(kind, good, adapter))
            for path, is_key in self.locations(good):
                for private in ("203.0.113.9", "Alice", "worker@example.invalid"):
                    planted = copy.deepcopy(good)
                    parent = planted
                    for key in path[:-1]:
                        parent = parent[key]
                    if is_key:
                        parent[private] = parent.pop(path[-1])
                    else:
                        parent[path[-1]] = private
                    with self.subTest(kind=kind, adapter=adapter, path=path, key=is_key, private=private):
                        self.round_trip(kind, planted, adapter, private)
