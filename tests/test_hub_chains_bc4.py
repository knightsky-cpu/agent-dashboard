"""BC4 at the hub: lines start where work came from and end where it was merged. Invented values only."""
import hashlib
import json
import unittest

from tests import test_hub_store as base
from tests.test_hub_chains import ChainCase, BASE, WORK, MORE, DOCS


class OriginTests(unittest.TestCase):
    def origin(self, *records):
        return self.module.Store._origin(list(records))

    def setUp(self):
        base.StoreTests.setUp(self)

    def test_made_and_sent_wins_over_made(self):
        self.assertEqual(self.origin(("alpha", 100, True, True), ("charlie", 90, True, False)), "alpha")

    def test_earliest_made_when_none_sent(self):
        self.assertEqual(self.origin(("bravo", 110, True, False), ("alpha", 100, True, False)), "alpha")

    def test_a_copy_never_beats_the_original_within_a_minute(self):
        self.assertEqual(self.origin(("bravo", 95, False, False), ("alpha", 100, True, True)), "alpha")
        self.assertEqual(self.origin(("bravo", 40, False, False), ("alpha", 100, True, True)), "alpha")
        self.assertIsNone(self.origin(("bravo", 39, False, False), ("alpha", 100, True, True)))

    def test_only_arrived_records_mean_outside(self):
        self.assertIsNone(self.origin(("bravo", 95, False, False), ("alpha", 100, False, False)))
        self.assertIsNone(self.origin())

    def test_a_tie_goes_the_same_way_every_time(self):
        self.assertEqual(self.origin(("bravo", 100, True, False), ("alpha", 100, True, False)), "alpha")
        self.assertEqual(self.origin(("alpha", 100, True, False), ("bravo", 100, True, False)), "alpha")


DAY = 86400
NOW = 10 * DAY


class BC4Case(ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def project(self, *trees, trunk=(BASE,), project="p", repo="lab", entered=None):
        value = ChainCase.project(self, *trees, trunk=trunk, project=project, repo=repo)
        value["entered"] = entered
        value["worktrees"] = [dict(tree, base=tree.get("base")) for tree in value["worktrees"]]
        return value

    def bc4(self, host, *trees, trunk=(BASE,), entered=(), now=NOW, project="p"):
        repos = [self.project(*trees, trunk=trunk, project=project,
                              entered=None if entered is None else [list(item) for item in entered])]
        self.send(host, {"repos": repos}, now=now)

    def lane(self, code=WORK, work="ahead", active=True, base_code=BASE, kind="linked", branch="mn/lane-1"):
        return dict(self.tree(branch=branch, code=code, work=work, active=active, kind=kind), base=base_code)

    def main(self, code=BASE):
        return self.tree("main", code, "new", kind="main")

    def links(self, now=NOW, store=None):
        return ChainCase.links(self, now, store)


class StoryTests(BC4Case):
    def test_led_from_one_machine_built_on_another(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.assertEqual(self.links(), [("alpha", "bravo", "build-lane-1")])
        # The builder fetches the merged trunk before the lead's report says it merged.
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 20)
        self.assertEqual(len(self.links(NOW + 20)), 1)
        self.bc4("alpha", self.main(WORK), trunk=(WORK, BASE),
                 entered=[(WORK, NOW, True, True), (BASE, NOW - 100, True, True)], now=NOW + 30)
        self.assertEqual(self.links(NOW + 30)[1:], [("bravo", "alpha", "merge-lane-1")])

    def test_lab_ops_story_is_unchanged(self):
        self.bc4("alpha", self.lane(code=MORE, active=False), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("beta", self.lane(code=MORE, kind="clone", work=None), trunk=None, entered=None)
        self.assertEqual(self.links(), [("alpha", "beta", "build-lane-1")])
        self.bc4("alpha", self.lane(code=WORK, active=False), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("alpha", self.lane(code=WORK, work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 5, True, True), (BASE, NOW - 100, True, True)], now=NOW + 10)
        self.assertEqual(self.links(NOW + 10)[1:], [("beta", "alpha", "merge-lane-1")])

    def test_merged_outside_keeps_bc3s_merge(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.bc4("alpha", self.main(WORK), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 20, False, False), (BASE, NOW - 100, True, True)], now=NOW + 25)
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 30)
        self.assertEqual(self.links(NOW + 30)[1:], [("bravo", "bravo", "merge-lane-1")])

    def test_a_fast_clock_is_corrected_before_comparing(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW + 100, True, True)])
        self.hub.db.execute("UPDATE hosts SET offset_s = -200 WHERE host_id = 'alpha'")
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.assertEqual(self.links(), [("alpha", "bravo", "build-lane-1")])

    def test_a_stale_base_starts_from_home(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 8 * DAY, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 8 * DAY + 20, False, False)])
        self.assertEqual(self.links(), [("bravo", "bravo", "build-lane-1")])

    def test_a_stacked_job_starts_from_home(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        under = self.lane(branch="mn/a")
        self.bc4("bravo", under, entered=[(BASE, NOW - 85, False, False)])
        self.bc4("bravo", under, self.lane(branch="mn/b"), entered=[(BASE, NOW - 85, False, False)], now=NOW + 1)
        self.bc4("bravo", under, self.lane(branch="mn/b", code=MORE), entered=[(BASE, NOW - 85, False, False)],
                 now=NOW + 2)
        self.assertEqual(self.links(NOW + 2), [("alpha", "bravo", "build-a"), ("bravo", "bravo", "build-b")])

    def test_copies_without_a_trunk_or_records_are_not_waited_for(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.bc4("delta", self.lane(active=False, kind="clone", work=None), trunk=None, entered=None)
        self.bc4("charlie", self.main(), entered=None, now=NOW + 1)
        self.bc4("alpha", self.main(WORK), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 5, True, True), (BASE, NOW - 100, True, True)], now=NOW + 10)
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 20)
        self.assertEqual(self.links(NOW + 20)[1:], [("bravo", "alpha", "merge-lane-1")])


class WaitTests(BC4Case):
    def setUp(self):
        BC4Case.setUp(self)
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 20)

    def test_the_hub_waits_for_a_late_merger(self):
        self.assertEqual(len(self.links(NOW + 20)), 1)
        self.bc4("alpha", self.main(WORK), trunk=(WORK, BASE),
                 entered=[(WORK, NOW, True, True), (BASE, NOW - 100, True, True)], now=NOW + 300)
        self.assertEqual(self.links(NOW + 300)[1:], [("bravo", "alpha", "merge-lane-1")])

    def test_the_wait_ends_after_ten_minutes_on_any_report(self):
        quiet = self.tree("main", BASE, "new", kind="main", name="other")
        self.bc4("charlie", quiet, entered=[(BASE, NOW - 50, False, False)], project="q", now=NOW + 100)
        self.bc4("charlie", quiet, entered=[(BASE, NOW - 50, False, False)], project="q", now=NOW + 619)
        self.assertEqual(len(self.links(NOW + 619)), 1)
        self.bc4("charlie", quiet, entered=[(BASE, NOW - 50, False, False)], project="q", now=NOW + 621)
        self.assertEqual(self.links(NOW + 621)[1:], [("bravo", "bravo", "merge-lane-1")])

    def test_a_merge_found_after_the_wait_is_not_drawn_again(self):
        quiet = self.tree("main", BASE, "new", kind="main", name="other")
        self.bc4("charlie", quiet, entered=[], project="q", now=NOW + 621)
        self.bc4("alpha", self.main(WORK), trunk=(WORK, BASE),
                 entered=[(WORK, NOW, True, True), (BASE, NOW - 100, True, True)], now=NOW + 700)
        self.assertEqual(len(self.links(NOW + 700)), 2)


class ReviewTests(BC4Case):
    def test_every_machine_s_records_count_however_many_report(self):
        for n in range(8):
            self.bc4("h%d" % n, self.main(), entered=[(BASE, NOW - 90, False, False)], now=NOW - 500 + n)
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)], now=NOW - 400)
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.assertEqual(self.links(), [("alpha", "bravo", "build-lane-1")])

    def test_a_wait_whose_merge_went_away_is_dropped(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 20)
        self.assertTrue(any("wait" in state for state in self.states().values()))
        self.bc4("bravo", self.lane(active=False), entered=[(BASE, NOW - 85, False, False)], now=NOW + 30)
        self.assertFalse(any("wait" in state for state in self.states().values()))
        self.assertEqual(self.hub._next_wait, float("inf"))

    def test_a_machine_that_reported_since_without_the_job_is_not_waited_for(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("charlie", self.main(), entered=[(BASE, NOW - 90, False, False)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 20)
        self.bc4("alpha", self.main(WORK), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 25, False, False), (BASE, NOW - 100, True, True)], now=NOW + 30)
        self.assertEqual(len(self.links(NOW + 30)), 1)
        self.bc4("charlie", self.main(), dict(self.main(), id="c" * 12, name="spare"),
                 entered=[(BASE, NOW - 90, False, False)], now=NOW + 40)
        self.assertEqual(self.links(NOW + 40)[1:], [("bravo", "bravo", "merge-lane-1")])


class SecondReviewHubTests(BC4Case):
    def waiting(self):
        self.bc4("alpha", self.main(), entered=[(BASE, NOW - 100, True, True)])
        self.bc4("bravo", self.lane(), entered=[(BASE, NOW - 85, False, False)])
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 20)

    def test_a_merge_drawn_after_the_wait_leaves_no_wait(self):
        self.waiting()
        quiet = self.tree("main", BASE, "new", kind="main", name="other")
        self.bc4("charlie", quiet, entered=[], project="q", now=NOW + 621)
        self.assertEqual(len(self.links(NOW + 621)), 2)
        self.assertFalse(any("wait" in state or "wait_from" in state for state in self.states().values()))
        self.assertEqual(self.hub._next_wait, float("inf"))

    def test_a_job_unsure_for_a_moment_keeps_its_wait(self):
        self.waiting()
        before = [state["wait"] for state in self.states().values() if "wait" in state]
        self.bc4("bravo", self.lane(code=None, work=None, active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 30)
        self.assertEqual(self.hub._next_wait, float("inf"), "an unsure job does not re-run every report")
        self.bc4("bravo", self.lane(work="in", active=False), trunk=(WORK, BASE),
                 entered=[(WORK, NOW + 15, False, False), (BASE, NOW - 85, False, False)], now=NOW + 40)
        self.assertEqual([state["wait"] for state in self.states().values() if "wait" in state], before)


class OlderCollectorTests(ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_bc3_collectors_fall_back(self):
        self.report("alpha", self.tree("main", BASE, "new", kind="main"))
        self.report("bravo", self.tree(code=WORK, active=True))
        self.report("bravo", self.tree(code=WORK, work="in"), trunk=(WORK, BASE))
        self.assertEqual(self.links(100), [("bravo", "bravo", "build-lane-1"), ("bravo", "bravo", "merge-lane-1")])


if __name__ == "__main__":
    unittest.main()
