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


if __name__ == "__main__":
    unittest.main()
