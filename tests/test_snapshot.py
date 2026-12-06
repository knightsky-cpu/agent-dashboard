from pathlib import Path
import sys
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import snapshot


class SnapshotSaneTests(unittest.TestCase):
    def good_reading(self):
        return {
            "ok": True,
            "load": ["0.1", "0.2", "0.3"],
            "cores": 4,
            "mem_total": 8192,
            "procs": [{"tool": "codex", "label": "lane-1"}],
        }

    def test_good_input_keeps_reading_and_normalizes_load(self):
        reading = self.good_reading()
        expected = {**reading, "load": [0.1, 0.2, 0.3]}
        self.assertEqual(snapshot.sane(reading), expected)

    def test_missing_keys_are_rejected(self):
        for key in ("load", "cores", "mem_total"):
            with self.subTest(key=key):
                reading = self.good_reading()
                del reading[key]
                self.assertEqual(snapshot.sane(reading), {"ok": False, "procs": None})
        self.assertEqual(snapshot.sane({}), {"ok": False, "procs": None})

    def test_non_list_procs_becomes_none(self):
        for procs in ({}, "synthetic", None):
            with self.subTest(procs=procs):
                reading = self.good_reading()
                reading["procs"] = procs
                expected = {**reading, "load": [0.1, 0.2, 0.3], "procs": None}
                self.assertEqual(snapshot.sane(reading), expected)

    def test_non_dict_input_is_rejected(self):
        for reading in (None, [], "synthetic", 42):
            with self.subTest(reading=reading):
                self.assertEqual(snapshot.sane(reading), {"ok": False, "procs": None})


if __name__ == "__main__":
    unittest.main()
