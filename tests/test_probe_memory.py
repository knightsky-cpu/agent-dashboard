from pathlib import Path
import sys
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import probe


class DarwinMemoryTests(unittest.TestCase):
    def read_metrics(self, level, pressure="free percentage: 73%\n"):
        responses = {
            ("sysctl", "-n", "hw.ncpu"): "6\n",
            ("sysctl", "-n", "vm.loadavg"): "{ 0.25 0.50 0.75 }\n",
            ("sysctl", "-n", "hw.memsize"): "10003\n",
            ("sysctl", "-n", "kern.memorystatus_level"): level,
            ("memory_pressure",): pressure,
        }
        calls = []

        def fake_sh(command, timeout=15):
            command = tuple(command)
            self.assertIn(command, responses)
            calls.append((command, timeout))
            return responses[command]

        with patch.object(probe, "sh", side_effect=fake_sh):
            reading = probe.metrics_darwin()
        return reading, calls

    def expected_reading(self, pct, used, note):
        return {
            "ok": True, "cores": 6, "load": [0.25, 0.5, 0.75],
            "mem_total": 10003, "mem_used": used, "mem_used_pct": pct,
            "mem_note": note,
        }

    def test_status_level_supplies_used_memory_without_memory_pressure(self):
        reading, calls = self.read_metrics("62\n")
        self.assertEqual(reading["mem_used_pct"], 38)
        self.assertEqual(reading["mem_used"], round(10003 * 38 / 100))
        self.assertEqual(
            reading, self.expected_reading(38, 3801, "from memory status level")
        )
        self.assertNotIn(("memory_pressure",), [command for command, _ in calls])

    def test_status_level_accepts_both_percentage_boundaries(self):
        for level, pct, used in (("0\n", 100, 10003), ("100\n", 0, 0)):
            with self.subTest(level=level):
                reading, calls = self.read_metrics(level)
                self.assertEqual(
                    reading, self.expected_reading(pct, used, "from memory status level")
                )
                self.assertNotIn(("memory_pressure",), [command for command, _ in calls])

    def assert_pressure_fallback(self, level):
        reading, calls = self.read_metrics(level)
        self.assertEqual(
            reading, self.expected_reading(27, 2701, "from memory pressure")
        )
        self.assertEqual(calls[-2:], [
            (("sysctl", "-n", "kern.memorystatus_level"), 15),
            (("memory_pressure",), 20),
        ])

    def test_empty_status_level_uses_memory_pressure(self):
        self.assert_pressure_fallback("")

    def test_non_integer_status_level_uses_memory_pressure(self):
        for level in ("62.5\n", "unavailable\n"):
            with self.subTest(level=level):
                self.assert_pressure_fallback(level)

    def test_out_of_range_status_level_uses_memory_pressure(self):
        for level in ("-1\n", "101\n"):
            with self.subTest(level=level):
                self.assert_pressure_fallback(level)

    def test_unreadable_memory_pressure_preserves_unknown_memory(self):
        for pressure in ("", "synthetic unavailable\n"):
            with self.subTest(pressure=pressure):
                reading, calls = self.read_metrics("", pressure=pressure)
                self.assertEqual(
                    reading, self.expected_reading(None, None, "from memory pressure")
                )
                self.assertEqual(calls[-1], (("memory_pressure",), 20))


if __name__ == "__main__":
    unittest.main()
