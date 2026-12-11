"""BC3 wire rules at the collector and the hub; invented values only."""
import copy
import json
import unittest
from unittest.mock import patch

from tests import test_collector_run as running
from tests import test_hub_store as base
from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe
from tests.test_collector_worktrees import data as older


def data():
    value = older()
    value["repos"][0].update(project="0123456789ab", main_codes=["0123456789", "abcdef0123"])
    value["repos"][0]["worktrees"][0].update(code="0123456789", work="ahead", active=True)
    return value


def accepted():
    yield older()
    for target, key, values in (("repo", "project", (None, "0" * 12)),
                                ("repo", "main_codes", (None, [], ["%010x" % n for n in range(64)])),
                                ("tree", "code", (None, "f" * 10)),
                                ("tree", "work", (None, "new", "in", "ahead", "old")),
                                ("tree", "active", (True, False))):
        for item in values:
            value = data()
            (value["repos"][0] if target == "repo" else value["repos"][0]["worktrees"][0])[key] = item
            yield value
    value = data()
    value["repos"] = [dict(copy.deepcopy(value["repos"][0]), main_codes=["%010x" % n for n in range(size)],
                           worktrees=[dict(value["repos"][0]["worktrees"][0], id="%012x" % index)])
                      for index, size in enumerate([64] * 6 + [16])]
    yield value


def refused():
    hexes = ("", "a" * 9, "a" * 11, "A" * 10, "g" * 10, "a" * 10 + "\n", 1, 1.0, True, [], {})
    for item in ("", "a" * 11, "a" * 13, "A" * 12, "g" * 12, "a" * 12 + "\n", 1, True, [], {}):
        value = data()
        value["repos"][0]["project"] = item
        yield value
    for item in ("", {}, 1, True, ["a" * 10] * 2, ["%010x" % n for n in range(65)]) + tuple([bad] for bad in hexes + (None,)):
        value = data()
        value["repos"][0]["main_codes"] = item
        yield value
    for item in hexes:
        value = data()
        value["repos"][0]["worktrees"][0]["code"] = item
        yield value
    for item in ("", "NEW", "ahead ", "other", 1, True, [], {}):
        value = data()
        value["repos"][0]["worktrees"][0]["work"] = item
        yield value
    for item in (None, 0, 1, "true", [], {}):
        value = data()
        value["repos"][0]["worktrees"][0]["active"] = item
        yield value
    for target, keys in (("repo", ("project", "main_codes")), ("tree", ("code", "work", "active"))):
        for key in keys:
            value = data()
            del (value["repos"][0] if target == "repo" else value["repos"][0]["worktrees"][0])[key]
            yield value
            value = older()
            (value["repos"][0] if target == "repo" else value["repos"][0]["worktrees"][0])[key] = (
                data()["repos"][0] if target == "repo" else data()["repos"][0]["worktrees"][0])[key]
            yield value
    value = data()
    mixed = older()["repos"][0]
    mixed["worktrees"][0]["id"] = "b" * 12
    value["repos"].append(mixed)
    yield value
    value = data()
    value["repos"][0]["worktrees"].append(dict(older()["repos"][0]["worktrees"][0], id="b" * 12))
    yield value
    value = data()
    value["repos"] = [dict(copy.deepcopy(value["repos"][0]), main_codes=["%010x" % n for n in range(size)],
                           worktrees=[dict(value["repos"][0]["worktrees"][0], id="%012x" % index)])
                      for index, size in enumerate([64] * 6 + [17])]
    yield value


class CollectorWireTests(CollectorCase):
    def test_exact_new_fields_and_the_older_shape_pass_unchanged(self):
        self.config()
        spool = self.spool()
        for value in accepted():
            with self.subTest(value=value):
                spool.emit("git.worktrees", value, 100, 10, adapter="sampler")
                last = [json.loads(line) for path in sorted(spool.folder.glob("seg-*.jsonl"))
                        for line in path.read_text().splitlines()][-1]
                self.assertEqual(last["data"], value)

    def test_anything_else_is_refused_before_it_is_written(self):
        self.config()
        spool = self.spool()
        for value in refused():
            with self.subTest(value=value), self.assertRaises(self.collector.EventRefused):
                spool.emit("git.worktrees", value, 100, 10, adapter="sampler")
        self.assertEqual(spool.state["host_seq"], 0)


class HubWireTests(unittest.TestCase):
    setUp = base.StoreTests.setUp
    open_store = base.StoreTests.open_store
    event = base.StoreTests.event
    header = base.StoreTests.header
    ingest = base.StoreTests.ingest

    def inventory(self, seq, value):
        return self.event(seq, "git.worktrees", value, source={"adapter": "sampler", "version": "1"})

    def test_exact_new_fields_and_the_older_shape_are_stored(self):
        store = self.open_store()
        for seq, value in enumerate(accepted(), 1):
            with self.subTest(value=value):
                self.assertEqual(self.ingest(store, [self.inventory(seq, value)], self.header(last=seq), since=seq - 1),
                                 (1, 0, False))
                self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], value)

    def test_anything_else_is_refused_and_counted(self):
        store = self.open_store()
        for seq, value in enumerate(refused(), 1):
            with self.subTest(value=value):
                self.assertEqual(self.ingest(store, [self.inventory(seq, value)], self.header(last=seq), since=seq - 1),
                                 (0, 1, False))
        self.assertIsNone(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"])


class SampleTests(CollectorCase):
    def run_collector(self, probe):
        self.config()
        self.clock = running.FakeClock()
        self.assertEqual(running.RunTests.run_loop(self, probe), 0)

    def test_the_sampler_hands_the_probe_its_facts_and_the_helpers_it_found(self):
        self.config()
        spool, probe, facts, seen = self.spool(), fake_probe(), object(), []
        def processes(darwin, worktrees=None, helpers=None):
            helpers[102] = "/invented/lab/sub"
            return [{"tool": "codex", "label": "lane-x", "pids": [101], "wt": worktrees({101: "/invented/lab"}).get(101)}]
        def discover(cwds, home, facts=None, helpers=None):
            seen.append((cwds, home, facts, helpers))
            return data(), {101: "a" * 12}
        probe.processes, probe.discover_worktrees = processes, discover
        self.collector.sample_once(spool, probe, False, lambda pid: None, lambda key: None, 1000, 10, facts=facts)
        self.assertEqual(seen, [({101: "/invented/lab"}, spool.home, facts, {102: "/invented/lab/sub"})])
        events = [json.loads(line) for path in spool.folder.glob("seg-*.jsonl") for line in path.read_text().splitlines()]
        self.assertEqual([e["data"] for e in events if e["kind"] == "git.worktrees"], [data()])
        self.assertNotIn("/invented", json.dumps(events))

    def test_the_collector_starts_git_facts_once_uses_them_and_closes_them(self):
        self.config()
        probe, made, used = fake_probe(), [], []
        class Facts:
            closed = False
            def __init__(self):
                made.append(self)
            def close(self):
                self.closed = True
        probe.GitFacts = Facts
        with patch.object(self.collector, "sample_once", side_effect=lambda *a, **k: used.append(k["facts"])):
            self.run_collector(probe)
        self.assertEqual((len(made), used[0] is made[0], made[0].closed), (1, True, True))

    def test_an_older_probe_or_a_failing_one_still_samples(self):
        for broken in (False, True):
            with self.subTest(broken=broken):
                probe, used = fake_probe(), []
                if broken:
                    probe.GitFacts = lambda: 1 / 0
                with patch.object(self.collector, "sample_once", side_effect=lambda *a, **k: used.append(k["facts"])), \
                        patch("sys.stderr"):
                    self.run_collector(probe)
                self.assertEqual(used[:1], [None])


if __name__ == "__main__":
    unittest.main()
