"""Invented vitals through the real hub boundary, with no external readers."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import hub_store
import live


def reading():
    return {"v": 1, "cpu": {"pct": 25.5, "cores": [0, 100], "mhz": 2400},
            "mem": {"used": 20, "total": 80, "pressure": "normal", "swap_used": 0, "swap_total": 10},
            "disk": {"used": 10, "total": 40, "read_bps": 3, "write_bps": 4},
            "net": {"rx_bps": 5, "tx_bps": 6},
            "temp": {"cpu_c": 42.5, "gpu_c": None, "fans_rpm": [0, 500]},
            "gpu": {"kind": "nvidia", "util_pct": 70, "vram_used": 10, "vram_total": 40},
            "power": {"w": 12.5, "source": "gpu"}, "battery": {"pct": 90, "charging": False},
            "gw_ms": 1.5, "uptime_s": 200, "load": [0.1, 0.2, 0.3]}


class HubVitalsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "state" / "hub.sqlite"
        self.store = hub_store.Store(self.path)
        self.addCleanup(lambda: self.store.db.close())
        self.guard = mock.patch("subprocess.Popen", side_effect=AssertionError("external reader"))
        self.guard.start()
        self.addCleanup(self.guard.stop)

    def ingest(self, data, seq=1, host="alpha", epoch="a" * 32, kind="host.vitals", since=None):
        header = dict(v=1, host_id=host, epoch=epoch, boot_id="boot-1", first_seq=1,
                      last_seq=seq, now=1000 + seq)
        event = dict(v=1, kind=kind, host_id=host, epoch=epoch, boot_id="boot-1", host_seq=seq,
                     ts=1000 + seq, mono=seq, provenance="observed",
                     source={"adapter": "sampler", "version": "1"}, data=data)
        return self.store.ingest(host, header, [json.dumps(event)],
                                 seq - 1 if since is None else since, 1000 + seq)

    def test_accepts_complete_contract_into_detached_snapshot(self):
        self.assertEqual(self.ingest(reading())[:2], (1, 0))
        view = self.store.snapshot(1001, 3)
        self.assertEqual(view["last_id"], 1)
        row = view["hosts"]["alpha"]["vitals"][0]
        self.assertEqual(row["data"], reading())
        self.assertEqual((row["id"], row["ts_ingest"], row["host_seq"]), (1, 1001, 1))
        row["data"]["cpu"]["cores"].append(3)
        self.assertEqual(self.store.snapshot(1001, 3)["hosts"]["alpha"]["vitals"][0]["data"], reading())

    def test_nulls_optional_fields_enums_and_list_boundaries(self):
        cases = [{}, {key: None for key in reading() if key != "v"},
                 {"v": 1, "cpu": {"cores": [100] * 256}, "temp": {"fans_rpm": [1] * 8}},
                 {"mem": {"pressure": "warn"}, "gpu": {"kind": "amd"}, "power": {"source": "package"}},
                 {"mem": {"pressure": "critical"}, "gpu": {"kind": "none"}, "power": {"source": "battery"}}]
        for seq, data in enumerate(cases, 1):
            with self.subTest(data=data):
                self.assertEqual(self.ingest(data, seq)[:2], (1, 0))

    def test_rejects_every_malformed_field_without_partial_sample(self):
        bad = {"v": [True, 2, "1", None], "cpu": [[], "private", {"pct": -1}, {"pct": 101},
                    {"pct": True}, {"cores": [0] * 257}, {"cores": ["private"]}, {"mhz": 2.5}],
               "mem": [{"pressure": "private"}], "temp": [{"cpu_c": "private"},
                    {"fans_rpm": [1] * 9}, {"fans_rpm": [2.5]}],
               "gpu": [{"kind": "private"}, {"util_pct": 2.5}, {"util_pct": 101}],
               "power": [{"source": "private"}, {"w": -1}],
               "battery": [{"pct": 101}, {"charging": 1}], "gw_ms": [-1, "private"],
               "uptime_s": [-1, 2.5, True], "load": [[1, 2], [1, 2, "private"], [-1, 0, 0]],
               "unknown": ["private"]}
        for group, fields in (("mem", ("used", "total", "swap_used", "swap_total")),
                              ("disk", ("used", "total", "read_bps", "write_bps")),
                              ("net", ("rx_bps", "tx_bps")),
                              ("gpu", ("vram_used", "vram_total"))):
            bad.setdefault(group, []).extend({field: value} for field in fields for value in (-1, True, 1.5, "private"))
        seq = 0
        for key, values in bad.items():
            for value in values:
                seq += 1
                with self.subTest(key=key, value=value):
                    data = reading()
                    data[key] = value
                    with self.assertRaises(ValueError):
                        hub_store._data("host.vitals", data, "sampler")
                    self.assertEqual(self.ingest(data, seq)[:2], (0, 1))
        self.assertEqual(self.store.events_since(0, 1000), [])

    def test_memory_cap_is_per_host_no_history_no_payload_on_reopen(self):
        for seq in range(1, 153):
            self.assertEqual(self.ingest({"cpu": {"pct": seq % 100}}, seq)[:2], (1, 0))
        self.ingest({"net": {"rx_bps": 17}}, host="beta")
        view = self.store.snapshot(1200, 3)
        self.assertEqual([r["host_seq"] for r in view["hosts"]["alpha"]["vitals"]], list(range(3, 153)))
        self.assertEqual(len(view["hosts"]["beta"]["vitals"]), 1)
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM events WHERE kind='host.vitals'").fetchone()[0], 0)
        self.store.db.close()
        self.store = hub_store.Store(self.path)
        self.assertEqual(self.store.snapshot(1200, 3)["hosts"]["alpha"]["vitals"], [])
        self.ingest({}, 153)
        self.assertGreater(self.store.snapshot(1200, 3)["last_id"], view["last_id"])

    def test_mixed_events_keep_unique_ordered_ids_and_sse_includes_vitals(self):
        self.ingest({}, 1, kind="heartbeat")
        self.ingest(reading(), 2)
        self.ingest({}, 3, kind="heartbeat")
        frames = []
        live.sse_stream(self.store, 0, frames.append, lambda: len(frames) >= 4,
                        lambda _: self.fail("all events available"))
        self.assertIn(b"id: 2\nevent: host.vitals\n", frames[2])
        self.assertEqual(json.loads(frames[2].split(b"data: ")[1]),
                         self.store.snapshot(1010, 3)["hosts"]["alpha"]["vitals"][0])
        self.assertEqual([e["id"] for e in self.store.events_since(0, 10)], [1, 3])
        self.assertEqual(self.store.id_range(), (1, 3))

    def test_failed_transaction_cannot_publish_uncommitted_vitals(self):
        original = self.store._insert
        def fail_after_insert(event, now, serialized=None):
            original(event, now, serialized)
            raise RuntimeError("invented storage failure")
        with mock.patch.object(self.store, "_insert", side_effect=fail_after_insert):
            with self.assertRaises(RuntimeError):
                self.ingest(reading())
        self.assertEqual(self.store.stream_events_since(0, 10), [])
        self.assertEqual(self.store.id_range(), (0, 0))
        self.assertEqual(self.store.snapshot(1010, 3)["hosts"], {})
        self.assertEqual(self.ingest(reading())[:2], (1, 0))

    def test_replayed_vitals_sequence_cannot_become_durable_history(self):
        self.ingest(reading())
        self.assertEqual(self.ingest({}, kind="heartbeat", since=0)[:2], (0, 0))
        self.assertEqual(self.store.events_since(0, 10), [])

    def test_replay_deduplicates_and_epoch_reset_discards_old_series(self):
        self.ingest(reading())
        self.assertEqual(self.ingest(reading(), since=0)[:2], (0, 0))
        self.assertEqual(len(self.store.snapshot(1010, 3)["hosts"]["alpha"]["vitals"]), 1)
        self.ingest({}, epoch="b" * 32, since=0)
        series = self.store.snapshot(1010, 3)["hosts"]["alpha"]["vitals"]
        self.assertEqual(len(series), 1)
        self.assertEqual(series[0]["epoch"], "b" * 32)


if __name__ == "__main__":
    unittest.main()
