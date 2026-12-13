"""FX-r (EXT-6): Serve reading is three-state. Invented fixtures only."""
import subprocess
import unittest

from tests import test_tailnet
from tests.test_tailnet import NOW


class ServeThreeStateTests(unittest.TestCase):
    setUp = test_tailnet.TailnetTests.setUp
    runner = test_tailnet.TailnetTests.runner
    feed = test_tailnet.TailnetTests.feed

    def read(self, runner=None):
        feed = self.feed(runner)
        feed.tick(NOW)
        value = feed.snapshot()
        return value["funnel_off"], value["serve_tailnet_only"]

    def test_failed_or_timed_out_serve_command_is_unknown_not_false(self):
        for failure in (subprocess.TimeoutExpired("tailscale", 5),
                        subprocess.CalledProcessError(1, "tailscale"), OSError("gone")):
            with self.subTest(failure=type(failure).__name__):
                def runner(argv, **kwargs):
                    if argv[1] == "serve":
                        raise failure
                    return self.runner(argv, **kwargs)
                self.assertEqual(self.read(runner), (None, None))

    def test_unrecognised_shape_is_unknown_never_true(self):
        for config in ({"Services": {}}, {"unknown": {}}, {"TCP": []},
                       {"AllowFunnel": {"alpha": "yes"}},
                       {"Web": {"alpha.example.test:443": {"Handlers": []}}},
                       {"Web": {"alpha.example.test:443": {"unknown": {}}}},
                       {"Foreground": {"task": {"Services": {}}}}):
            with self.subTest(config=config):
                self.serve = config
                self.assertEqual(self.read(), (None, None))

    def test_real_funnel_on_is_still_false(self):
        for config in ({"AllowFunnel": {"alpha.example.test:443": True}},
                       {"Foreground": {"s": {"AllowFunnel": {"alpha.example.test:443": True}}}}):
            with self.subTest(config=config):
                self.serve = config
                self.assertEqual(self.read(), (False, False))

    def test_recognised_off_is_still_true(self):
        self.serve = {"TCP": {"443": {"HTTPS": True}}, "AllowFunnel": {"alpha": False}}
        self.assertEqual(self.read(), (True, True))

    def test_known_funnel_on_wins_over_a_sibling_unrecognised_foreground(self):
        self.serve = {"Foreground": {"a": {"Services": {}},
                                     "b": {"AllowFunnel": {"alpha": True}}}}
        self.assertEqual(self.read(), (False, False))

    def test_real_funnel_on_wins_beside_unrecognised_parts(self):
        for config in ({"AllowFunnel": {"x": True}, "Services": {}},
                       {"AllowFunnel": {"x": True, "y": "yes"}},
                       {"Foreground": {"s": {"AllowFunnel": {"x": True}, "Services": {}}}}):
            with self.subTest(config=config):
                self.serve = config
                self.assertEqual(self.read(), (False, False))

    def test_unrecognised_beside_only_off_flags_stays_unknown(self):
        for config in ({"AllowFunnel": {"x": False}, "Services": {}},
                       {"AllowFunnel": {"x": False, "y": "yes"}}):
            with self.subTest(config=config):
                self.serve = config
                self.assertEqual(self.read(), (None, None))


if __name__ == "__main__":
    unittest.main()
