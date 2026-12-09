"""MV1 contract and scheduling, using invented readings only."""
from contextlib import redirect_stderr
import copy
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch

from tests.test_collector_spool import CollectorCase
from tests import test_collector_run as run_support
from tests.test_collector_sampler import fake_probe

setUpModule = run_support.setUpModule
tearDownModule = run_support.tearDownModule


READING = {
    "v": 1, "cpu": {"pct": 50.5, "cores": [0, 100], "mhz": 2400},
    "mem": {"used": 100, "total": 200, "pressure": "normal", "swap_used": 0, "swap_total": 300},
    "disk": {"used": 100, "total": 200, "read_bps": 5, "write_bps": 6},
    "net": {"rx_bps": 7, "tx_bps": 8},
    "temp": {"cpu_c": 45.5, "gpu_c": 50, "fans_rpm": [1200]},
    "gpu": {"kind": "nvidia", "util_pct": 20, "vram_used": 100, "vram_total": 200},
    "power": {"w": 12.5, "source": "gpu"}, "battery": {"pct": 50, "charging": False},
    "gw_ms": 1.5, "uptime_s": 1000, "load": [0.1, 0.2, 0.3],
}


class SyntheticPython:
    version_info = (3, 9)

    def __getattr__(self, name):
        return getattr(sys, name)


class VitalsCollectorCase(CollectorCase):
    def setUp(self):
        # Collector import computes label exclusions from the home directory.
        home = Path(__file__).resolve().parents[1] / ".tmp/lane-mv/home"
        with patch("os.path.expanduser", return_value=str(home)):
            super().setUp()
        for guard in (
            patch.object(self.collector.secrets, "token_hex", return_value="a" * 32),
            patch.object(self.collector, "sys", SyntheticPython()),
        ):
            guard.start()
            self.addCleanup(guard.stop)


class ContractTests(VitalsCollectorCase):
    def test_spool_epoch_is_synthetic(self):
        self.config()
        self.assertEqual(self.spool().state["epoch"], "a" * 32)
        self.assertEqual(self.collector.USER_NAMES, {"home"})

    def test_spool_never_writes_a_partially_cleaned_vitals_sample(self):
        self.config()
        writer = self.spool()
        for data in (dict(READING, name="private-sentinel"), {"cpu": {"pct": 101}}, {"v": True}):
            with self.assertRaises(ValueError):
                writer.emit("host.vitals", data, 1000, 50)
            self.assertEqual(writer.state["host_seq"], 0)
        self.assertEqual(list(writer.folder.glob("seg-*.jsonl")), [])

    def clean(self, data):
        return self.collector._clean_data("host.vitals", data)

    def test_every_field_round_trips_and_unknown_fields_are_removed_recursively(self):
        self.assertEqual(self.clean(READING), READING)
        data = copy.deepcopy(READING)
        data["name"] = "private-sentinel"
        for value in data.values():
            if isinstance(value, dict):
                value["name"] = "private-sentinel"
        self.assertEqual(self.clean(data), READING)
        self.assertEqual(self.collector.DATA_KEYS["host.vitals"], set(READING))

    def test_each_field_rejects_wrong_types_ranges_and_nonfinite_numbers(self):
        for group, fields in READING.items():
            if not isinstance(fields, dict):
                fields = {None: fields}
            for key, value in fields.items():
                if type(value) is bool:
                    bad = [0, 1, "false", [], {}]
                elif isinstance(value, str):
                    bad = ["private-sentinel", 1, True, [], {}]
                elif isinstance(value, list):
                    bad = ["private-sentinel", {}, [True], [float("nan")], [-1]]
                    bad += [[1] * (257 if key == "cores" else 9)] if key else [[1, 2], [1] * 4]
                else:
                    bad = ["private-sentinel", True, [], {}, float("nan"), float("inf"), 10 ** 400]
                    if group != "temp":
                        bad.append(-1)
                    if type(value) is int and not (key == "gpu_c" or (group == "battery" and key == "pct")):
                        bad.append(1.5)
                    if key in ("pct", "util_pct"):
                        bad.append(101)
                    if group == "v":
                        bad.extend([0, 2, None])
                for invalid in bad:
                    with self.subTest(group=group, key=key, invalid=repr(invalid)[:30]):
                        data = {group: invalid if key is None else {key: invalid}}
                        cleaned = self.clean(data)
                        self.assertNotIn(group, cleaned) if key is None else self.assertNotIn(key, cleaned.get(group, {}))

    def test_documented_numeric_bounds_at_edges_and_outside(self):
        bounds = {
            "cpu": {"pct": (0, 100), "cores": (0, 100), "mhz": (0, 20000)},
            "mem": dict.fromkeys(("used", "total", "swap_used", "swap_total"), (0, 2**60)),
            "disk": dict.fromkeys(("used", "total", "read_bps", "write_bps"), (0, 2**60)),
            "net": dict.fromkeys(("rx_bps", "tx_bps"), (0, 2**60)),
            "temp": {"cpu_c": (-50, 150), "gpu_c": (-50, 150), "fans_rpm": (0, 30000)},
            "gpu": {"util_pct": (0, 100), "vram_used": (0, 2**60), "vram_total": (0, 2**60)},
            "power": {"w": (0, 5000)}, "battery": {"pct": (0, 100)},
            "gw_ms": {None: (0, 60000)}, "uptime_s": {None: (0, 3155760000)},
            "load": {None: (0, 10000)},
        }
        for group, fields in bounds.items():
            for key, (lo, hi) in fields.items():
                for value in (lo - 1, lo, hi, hi + 1):
                    with self.subTest(group=group, key=key, value=value):
                        item = [value] * 3 if group == "load" else [value] if key in ("cores", "fans_rpm") else value
                        data = {group: {key: item} if key else item}
                        cleaned = self.clean(data)
                        if lo <= value <= hi:
                            self.assertEqual(cleaned, data)
                        elif key:
                            self.assertNotIn(key, cleaned.get(group, {}))
                        else:
                            self.assertNotIn(group, cleaned)

    def test_finite_below_zero_temperatures_are_valid_numbers(self):
        data = {"temp": {"cpu_c": -5.5, "gpu_c": -1}}
        self.assertEqual(self.clean(data), data)

    def test_nullable_missing_enums_caps_and_container_failures(self):
        self.assertEqual(self.clean({}), {})
        for group, fields in READING.items():
            if group == "v":
                continue
            self.assertEqual(self.clean({group: None}), {group: None})
            if isinstance(fields, dict):
                nullable = dict.fromkeys(fields)
                self.assertEqual(self.clean({group: nullable}), {group: nullable})
                for bad in ([], "private-sentinel", 7, True):
                    self.assertNotIn(group, self.clean({group: bad}))
        for pressure in ("normal", "warn", "critical"):
            self.assertEqual(self.clean({"mem": {"pressure": pressure}}), {"mem": {"pressure": pressure}})
        for kind in ("nvidia", "amd", "none"):
            self.assertEqual(self.clean({"gpu": {"kind": kind}}), {"gpu": {"kind": kind}})
        for source in ("gpu", "package", "battery"):
            self.assertEqual(self.clean({"power": {"source": source}}), {"power": {"source": source}})
        for group, key, n in (("cpu", "cores", 256), ("temp", "fans_rpm", 8)):
            self.assertEqual(self.clean({group: {key: [0] * n}}), {group: {key: [0] * n}})
        for data in (None, [], "private-sentinel", 1):
            with self.assertRaises(ValueError):
                self.clean(data)

    def test_invalid_interval_is_rejected_and_default_and_bounds_work(self):
        self.config()
        writer = self.spool()
        self.assertEqual(writer.config["vitals_interval"], 10)
        writer.close()
        for interval in (1, 1.5, 60):
            self.config(vitals_interval=interval)
            self.spool().close()
        for interval in (True, "2", 0, 61, 999, None, float("inf"), float("nan")):
            self.config(vitals_interval=interval)
            with self.subTest(interval=interval), self.assertRaises(ValueError):
                self.spool()

    def test_sampler_drops_entire_invalid_sample_and_sanitizes_failure(self):
        self.config()
        writer = self.spool()
        for darwin in (False, True):
            for data in (dict(READING, name="private-sentinel"), {"cpu": {"pct": 101}}, None):
                probe = SimpleNamespace(vitals=Mock(return_value=data))
                with redirect_stderr(io.StringIO()):
                    self.collector.vitals_once(writer, probe, darwin, 1000, 50)
                self.assertEqual(writer.state["host_seq"], 0)
                probe.vitals.assert_called_once_with(darwin)
            err = io.StringIO()
            with redirect_stderr(err):
                self.collector.vitals_once(writer, SimpleNamespace(vitals=Mock(side_effect=OSError("private-sentinel"))), darwin, 1000, 50)
            self.assertEqual(err.getvalue(), "vitals OSError\n")
        self.collector.vitals_once(writer, SimpleNamespace(vitals=lambda darwin: READING), False, 1000, 50)
        event = json.loads(next(writer.folder.glob("seg-*.jsonl")).read_text())
        self.assertEqual(event["data"], READING)
        self.assertEqual(event["source"]["adapter"], "sampler")


class VitalsTimerTests(VitalsCollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.clock = run_support.FakeClock()

    run_loop = run_support.RunTests.run_loop
    events = run_support.RunTests.events

    def test_independent_timer_and_sample_cadence(self):
        self.config(sample_interval=15, vitals_interval=1, adapter_interval=10)
        probe = fake_probe()
        probe.vitals = Mock(return_value=READING)
        self.assertEqual(self.run_loop(probe, max_loops=31), 0)
        events = self.events()
        self.assertEqual(events[0]["data"]["python"], "3.9")
        self.assertEqual([e["ts"] for e in events if e["kind"] == "host.vitals"], [1000 + n for n in range(31)])
        self.assertEqual([e["ts"] for e in events if e["kind"] == "host.sample"], [1000, 1015, 1030])
        self.assertEqual(probe.vitals.call_count, 31)

    def test_failing_vitals_does_not_stop_other_timers_or_recovery(self):
        self.config(vitals_interval=2)
        probe = fake_probe()
        probe.vitals = Mock(side_effect=[OSError("private-sentinel"), READING, READING])
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(self.run_loop(probe, max_loops=3), 0)
        self.assertEqual([e["ts"] for e in self.events() if e["kind"] == "host.vitals"], [1002, 1004])
        self.assertEqual(err.getvalue(), "vitals OSError\n")
