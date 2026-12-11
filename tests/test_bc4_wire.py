"""BC4 wire rules at the collector and the hub, and the report's new fields; invented values only."""
import copy
import json
import unittest
from unittest.mock import patch

from tests import test_bc3_wire as bc3
from tests.test_collector_worktrees import data as older
from tests.test_git_discovery import DiscoveryFactsCase
from tests.test_git_facts import Repo

CODES = ["0123456789", "abcdef0123"]


def data():
    value = bc3.data()
    value["repos"][0]["entered"] = [["0123456789", 1700000000, True, True], ["abcdef0123", 1700000100, False, False]]
    value["repos"][0]["worktrees"][0]["base"] = "abcdef0123"
    return value


def accepted():
    yield older()
    yield bc3.data()
    yield data()
    for target, key, values in (("repo", "entered", (None, [], [["abcdef0123", 1, False, True]])),
                                ("tree", "base", (None, "f" * 10))):
        for item in values:
            value = data()
            (value["repos"][0] if target == "repo" else value["repos"][0]["worktrees"][0])[key] = item
            yield value
    value = data()
    value["repos"][0]["main_codes"] = None
    value["repos"][0]["entered"] = None
    yield value
    value = data()
    trunk = ["%010x" % n for n in range(64)]
    value["repos"] = [dict(copy.deepcopy(value["repos"][0]), main_codes=trunk[:size],
                           entered=[[code, 5, True, False] for code in trunk[:size]],
                           worktrees=[dict(value["repos"][0]["worktrees"][0], id="%012x" % index)])
                      for index, size in enumerate([64, 64, 64, 8])]
    yield value


def refused():
    good = ["abcdef0123", 1700000000, True, False]
    bad_entries = [{}, 1, "x", [good, good], [good[:3]], [good + [True]],
                   [["fedcba9876", 1, True, False]], [["ABCDEF0123", 1, True, False]],
                   [["abcdef0123", 1.0, True, False]], [["abcdef0123", 0, True, False]],
                   [["abcdef0123", -5, True, False]], [["abcdef0123", True, True, False]],
                   [["abcdef0123", 2 ** 40, True, False]], [["abcdef0123", 1, 1, False]],
                   [["abcdef0123", 1, True, None]],
                   [["0123456789", 1, True, False], ["abcdef0123", 1, True, False], ["abcdef0123", 2, True, False]]]
    for item in bad_entries:
        value = data()
        value["repos"][0]["entered"] = item
        yield value
    value = data()
    value["repos"][0]["main_codes"] = None
    yield value
    for item in ("", "a" * 9, "A" * 10, 1, True, [], {}):
        value = data()
        value["repos"][0]["worktrees"][0]["base"] = item
        yield value
    for target, key in (("repo", "entered"), ("tree", "base")):
        value = data()
        del (value["repos"][0] if target == "repo" else value["repos"][0]["worktrees"][0])[key]
        yield value
        for shape in (older(), bc3.data()):
            (shape["repos"][0] if target == "repo" else shape["repos"][0]["worktrees"][0])[key] = (
                data()["repos"][0] if target == "repo" else data()["repos"][0]["worktrees"][0])[key]
            yield shape
    value = data()
    mixed = bc3.data()["repos"][0]
    mixed["worktrees"][0]["id"] = "b" * 12
    value["repos"].append(mixed)
    yield value
    value = data()
    trunk = ["%010x" % n for n in range(64)]
    value["repos"] = [dict(copy.deepcopy(value["repos"][0]), main_codes=trunk[:size],
                           entered=[[code, 5, True, False] for code in trunk[:size]],
                           worktrees=[dict(value["repos"][0]["worktrees"][0], id="%012x" % index)])
                      for index, size in enumerate([64, 64, 64, 9])]
    yield value


class CollectorWireTests(bc3.CollectorWireTests):
    def test_exact_new_fields_and_the_older_shapes_pass_unchanged(self):
        with patch.object(bc3, "accepted", accepted):
            bc3.CollectorWireTests.test_exact_new_fields_and_the_older_shape_pass_unchanged(self)

    def test_anything_else_is_refused_before_it_is_written(self):
        with patch.object(bc3, "refused", refused):
            bc3.CollectorWireTests.test_anything_else_is_refused_before_it_is_written(self)


class HubWireTests(bc3.HubWireTests):
    def test_exact_new_fields_and_the_older_shape_are_stored(self):
        with patch.object(bc3, "accepted", accepted):
            bc3.HubWireTests.test_exact_new_fields_and_the_older_shape_are_stored(self)

    def test_anything_else_is_refused_and_counted(self):
        with patch.object(bc3, "refused", refused):
            bc3.HubWireTests.test_anything_else_is_refused_and_counted(self)


class ReportTests(DiscoveryFactsCase):
    def fake(self, entered, bases=None):
        main = ["%010x" % n for n in range(64)]
        return (patch.object(self.facts, "lookup", side_effect=lambda common, heads, trunk: ("a" * 12, main, {})),
                patch.object(self.facts, "extra", side_effect=lambda common, heads: (
                    entered, {head: (bases or {}).get(head) for head in heads})))

    def test_the_report_carries_entered_and_base(self):
        lane = self.linked()
        head = lane.commit("x.txt")
        lookup, extra = self.fake([["%010x" % 3, 1700000000, True, False]], {head: "%010x" % 2})
        with lookup, extra:
            data = self.discover([lane.path])
        repo = data["repos"][0]
        self.assertEqual(repo["entered"], [["%010x" % 3, 1700000000, True, False]])
        self.assertEqual(self.trees(data)["lane-x"]["base"], "%010x" % 2)
        self.assertIsNone(self.trees(data)["lab"]["base"])

    def test_entered_shares_the_code_limit_after_the_trunk_codes(self):
        lookup, extra = self.fake([["%010x" % n, 5, True, False] for n in range(64)])
        with lookup, extra:
            repos = [Repo(self.temp / ("r%d" % n)) for n in range(4)]
            for repo in repos:
                repo.commit("a.txt")
            data = self.discover([repo.path for repo in repos])
        self.assertEqual([len(repo["main_codes"] or ()) for repo in data["repos"]], [64, 64, 64, 64])
        self.assertEqual([len(repo["entered"] or ()) for repo in data["repos"]], [64, 64, 0, 0])
        self.assertEqual([repo["entered"] is None for repo in data["repos"]], [False, False, True, True])

    def test_an_oversized_report_drops_entered_first_then_the_trunk_codes_then_everything_new(self):
        for limit, entered, codes, fields in ((100000, 64, 64, True), (3000, None, 64, True),
                                              (1500, None, None, True), (500, None, None, False)):
            lookup, extra = self.fake([["%010x" % n, 5, True, False] for n in range(64)])
            with self.subTest(limit=limit), patch.object(self.probe, "WT_REPORT_BYTES", limit), lookup, extra:
                for n in range(4):
                    if not (self.temp / ("l%d" % n)).exists():
                        self.linked("l%d" % n, "mn/l%d" % n)
                repo = self.discover([self.repo.path])["repos"][0]
                self.assertEqual("entered" in repo, fields)
                self.assertEqual(all("base" in tree for tree in repo["worktrees"]), fields)
                if fields:
                    self.assertEqual(repo["entered"] and len(repo["entered"]), entered)
                    self.assertEqual(repo["main_codes"] and len(repo["main_codes"]), codes)

    def test_codes_not_in_the_reported_trunk_are_left_out(self):
        lookup, extra = self.fake([["%010x" % 3, 5, True, False], ["f" * 10, 6, True, False]])
        with lookup, extra:
            data = self.discover([self.repo.path])
        self.assertEqual(data["repos"][0]["entered"], [["%010x" % 3, 5, True, False]])


if __name__ == "__main__":
    unittest.main()
