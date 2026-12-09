"""Full-text filtering and final wire validation, using invented metadata."""
import io
import json
import os
import time
from pathlib import Path
from unittest.mock import patch

from tests.test_account_info import load
from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe


class FilterOrderTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        self.store = load("hub_store").Store(self.home / "hub.sqlite")
        self.addCleanup(self.store.db.close)
        names = patch.object(self.collector, "USER_NAMES", {"fixture-user"})
        names.start()
        self.addCleanup(names.stop)

    def round_trip(self, data, **options):
        sequence = self.writer.state["host_seq"]
        self.writer.emit("host.sample", data, 100, 1, **options)
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read %d" % sequence,
                         self.home, out, err, 100), 0)
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(self.store.ingest("alpha", json.loads(lines[0]), lines[1:], sequence, 100),
                         (1, 0, False))
        return json.loads(lines[1])

    def test_full_email_ipv4_ipv6_spanning_cap_are_filtered_in_values_and_keys(self):
        for token in ("worker@example.invalid", "203.0.113.9", "2001:db8::1"):
            # Only an incomplete, unrecognizable prefix remains at character 200.
            dirty = "p" * (199 - len(token) // 2) + " " + token
            with self.subTest(token=token):
                event = self.round_trip({"sys": {"note": dirty, dirty: "drop-with-key"}})
                self.assertEqual(event["data"], {"sys": {"note": ""}})
                stored = [dict(row) for row in self.store.db.execute("SELECT * FROM events")]
                self.assertNotIn("drop-with-key", json.dumps(stored))

    def test_clean_truncation_trims_whitespace_without_blanking(self):
        clean = "x" * 199 + " z"
        event = self.round_trip({"sys": {"note": clean, clean: "kept"}})
        self.assertEqual(event["data"], {"sys": {"note": "x" * 199, "x" * 199: "kept"}})

    def test_second_filter_catches_name_boundary_created_by_cap(self):
        text = "p" * 187 + " fixture-userXYZ"
        self.assertEqual(text[:200], "p" * 187 + " fixture-user")
        event = self.round_trip({"sys": {"note": text, text: "drop-with-key"}})
        self.assertEqual(event["data"], {"sys": {"note": ""}})

    def sample_at_size(self, label, size):
        data = dict(procs=[dict(tool="claude", label=label, state="idle")], sys={"padding": []})
        padding = data["sys"]["padding"]
        wire_size = lambda: len(json.dumps(data, separators=(",", ":")).encode())
        while size - wire_size() > 203:
            padding.append("x" * 200)
        padding.append("x" * (size - wire_size() - 3))
        self.assertEqual(wire_size(), size)
        return data

    def test_filtered_label_growth_cannot_write_oversized_sample(self):
        self.round_trip(self.sample_at_size("ok", 65536))
        for label in ("al", " "):
            with self.subTest(label=label), patch.object(self.collector, "USER_NAMES", {"al"}):
                data = self.sample_at_size(label, 65534)
                before, sequence = self.snapshot(), self.writer.state["host_seq"]
                with self.assertRaises(ValueError):
                    self.writer.emit("host.sample", data, 100, 1)
                self.assertEqual(self.writer.state["host_seq"], sequence)
                self.assertEqual(self.snapshot(), before)

    def test_size_limit_is_applied_after_truncation(self):
        event = self.round_trip({"sys": {"note": "x" * 66000}})
        self.assertEqual(event["data"], {"sys": {"note": "x" * 200}})

    def test_long_clean_versions_never_refuse_the_event(self):
        versions = (("v" * 80, "v" * 64), ("v" * 63 + " x", ""),
                    ("v" * 51 + " fixture-userXYZ", ""))
        for adapter in ("sampler", "collector", "claude-register", "codex-rollout"):
            for version, expected in versions:
                with self.subTest(adapter=adapter, version=version):
                    event = self.round_trip({}, adapter=adapter, version=version)
                    self.assertEqual(event["source"]["version"], expected)

    def test_email_check_is_linear_on_at_runs_and_long_plain_tokens(self):
        for text in ("@" * 2000, "x" * 66000):
            with self.subTest(length=len(text)):
                start = time.perf_counter()
                safe = self.collector._private_string_safe(text)
                elapsed = time.perf_counter() - start
                self.assertTrue(safe)
                self.assertLess(elapsed, 0.05)
        for text in ("worker@example.invalid", "a@example.invalid", "b@example.invalid"):
            self.assertFalse(self.collector._private_string_safe(text))
        self.assertTrue(self.collector._private_string_safe("Core(TM) i9 CPU @ 3.20GHz"))

    def test_unicode_names_addresses_and_emails_are_compared_in_normalized_form(self):
        cases = [("groß", "GROSS"), ("weiss", "weiß"), ("café", "cafe\u0301"),
                 ("cafe\u0301", "CAFÉ"), ("fixture-user", "ｆｉｘｔｕｒｅ－ｕｓｅｒ"),
                 ("fixture-user", "path/FIXTURE-USER/leaf")]
        for invisible in ("\u200b", "\u200c", "\u200d", "\u2060", "\ufeff"):
            cases.extend(( ("fixture-user", "fixture-" + invisible + "user"),
                           ("fixture-user", "203.0." + invisible + "113.9"),
                           ("fixture-user", "2001:db8:" + invisible + ":1"),
                           ("fixture-user", "worker＠example．invalid")))
        for name, dirty in cases:
            with self.subTest(name=name, dirty=dirty), patch.object(self.collector, "USER_NAMES", {name}):
                event = self.round_trip({"sys": {"note": dirty, dirty: "drop-with-key"}})
                self.assertEqual(event["data"], {"sys": {"note": ""}})
                self.assertFalse(self.collector._private_string_safe(dirty))
        clean = "café processor"
        self.assertEqual(self.round_trip({"sys": {"note": clean}})["data"], {"sys": {"note": clean}})

    def test_restored_process_without_label_exits_and_saves_with_tool_label(self):
        for tool in ("claude", "codex", "agy"):
            with self.subTest(tool=tool):
                self.writer.state["procs"] = {"4242:k1": dict(pid=4242, start=100.0, tool=tool)}
                self.writer.save_state()
                self.writer.close()
                self.writer = self.spool()
                self.collector.sample_once(self.writer, fake_probe(), False,
                                           lambda pid: None, lambda key: None, 100, 1)
                lines = [json.loads(line) for path in sorted(self.writer.folder.glob("*.jsonl"))
                         for line in path.read_bytes().splitlines()]
                self.assertEqual(lines[-1]["kind"], "proc.exit")
                self.assertEqual(lines[-1]["data"], dict(pid=4242, start=100.0, tool=tool, label=tool))
                self.assertEqual(json.loads((self.home / "state.json").read_text())["procs"], {})

    def test_provenance_and_adapter_limits_refuse_before_reservation(self):
        for options in (dict(provenance="invented"), dict(provenance=None),
                        dict(adapter="a" * 65), dict(adapter=123)):
            with self.subTest(options=options):
                before, sequence = self.snapshot(), self.writer.state["host_seq"]
                with self.assertRaises(ValueError):
                    self.writer.emit("heartbeat", {}, 100, 1, **options)
                self.assertEqual(self.writer.state["host_seq"], sequence)
                self.assertEqual(self.snapshot(), before)
        for provenance in ("observed", "inferred"):
            event = self.round_trip({}, adapter="a" * 64, provenance=provenance)
            self.assertEqual(event["provenance"], provenance)
            self.assertEqual(event["source"]["adapter"], "a" * 64)
