"""The slower default feed retains the independent timers and explicit bounds."""
import os
from pathlib import Path
from unittest.mock import Mock

from tests import test_collector_vitals as vitals
from tests import test_collector_run as run_support
from tests.test_collector_sampler import fake_probe

setUpModule = run_support.setUpModule
tearDownModule = run_support.tearDownModule


class DefaultVitalsTests(vitals.VitalsCollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.clock = run_support.FakeClock()

    run_loop = run_support.RunTests.run_loop
    events = run_support.RunTests.events

    def test_missing_interval_uses_ten_second_default_and_keeps_sampler_cadence(self):
        writer = self.spool()
        self.assertEqual(writer.config["vitals_interval"], 10)
        writer.close()
        probe = fake_probe()
        probe.vitals = Mock(return_value=vitals.READING)
        self.assertEqual(self.run_loop(probe, max_loops=19), 0)
        self.assertEqual([e["ts"] for e in self.events() if e["kind"] == "host.vitals"],
                         [1000, 1010, 1020, 1030])
        self.assertEqual([e["ts"] for e in self.events() if e["kind"] == "host.sample"],
                         [1000, 1005, 1010, 1015, 1020, 1025, 1030])
