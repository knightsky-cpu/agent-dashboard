"""Synthetic C1 tests; subprocesses are forbidden throughout this module."""
from contextlib import ExitStack
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from tests.registry_isolation import guard_registry, isolated_registry
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


@isolated_registry
class CollectorCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        home_patch = patch.dict(os.environ, {"LAB_COLLECTOR_HOME": str(self.home)})
        home_patch.start()
        self.addCleanup(home_patch.stop)
        path = ROOT / "skill/scripts/collector.py"
        self.assertTrue(path.exists(), "collector is not implemented")
        spec = importlib.util.spec_from_file_location("collector_c1", str(path))
        self.collector = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.collector)
        guard_registry(self.collector)

    def config(self, **options):
        self.home.mkdir(exist_ok=True)
        (self.home / "config.json").write_text(json.dumps(dict(host_id="alpha", **options)))

    def spool(self):
        spool = self.collector.Spool(self.home, "boot-alpha")
        self.addCleanup(spool.close)
        return spool

    def snapshot(self):
        return {str(p.relative_to(self.home)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in self.home.rglob("*") if p.is_file()}


class BootTests(CollectorCase):
    def test_linux_and_darwin_use_only_injected_readers(self):
        def read_file(path):
            self.assertEqual(path, "/proc/sys/kernel/random/boot_id")
            return " linux-boot \n"

        def run_cmd(argv):
            self.assertEqual(argv, ["sysctl", "-n", "kern.bootsessionuuid"])
            return " darwin-boot \n"

        def forbidden(*args):
            self.fail("wrong boot reader")

        self.assertEqual(self.collector.boot_id(False, read_file, forbidden), "linux-boot")
        self.assertEqual(self.collector.boot_id(True, forbidden, run_cmd), "darwin-boot")

    def test_unreadable_boot_is_empty(self):
        def unreadable(*args):
            raise OSError("synthetic failure")

        for darwin in (False, True):
            self.assertEqual(self.collector.boot_id(darwin, unreadable, unreadable), "")

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


class SpoolOpenTests(CollectorCase):
    def test_fresh_state_and_private_modes(self):
        self.config()
        self.home.chmod(0o755)
        spool = self.spool()
        self.assertRegex(spool.state["epoch"], r"^[0-9a-f]{32}$")
        self.assertEqual(spool.state, dict(epoch=spool.state["epoch"], boot_id="boot-alpha",
                                          host_seq=0, claude={}, codex={}, procs={}))
        self.assertEqual(json.loads((self.home / "state.json").read_text()), spool.state)
        for path in (self.home, self.home / "spool"):
            self.assertEqual(path.stat().st_mode & 0o777, 0o700)
        for name in ("state.json", "lock"):
            self.assertEqual((self.home / name).stat().st_mode & 0o777, 0o600)
        self.assertEqual(spool.config["sample_interval"], 5)
        self.assertEqual(spool.config["adapter_interval"], 2)
        self.assertEqual(spool.config["max_segment_bytes"], 20971520)
        self.assertEqual(spool.config["max_segments"], 5)

    def test_second_writer_leaves_bytes_unchanged_then_close_releases_lock(self):
        self.config()
        first = self.spool()
        # Malformed state proves the loser must not load or repair state first.
        (self.home / "state.json").write_text("torn")
        before = self.snapshot()
        with self.assertRaisesRegex(RuntimeError, "^already running$"):
            self.spool()
        self.assertEqual(self.snapshot(), before)
        first.save_state()
        first.close()
        reopened = self.spool()
        self.assertEqual(reopened.state["epoch"], first.state["epoch"])

    def test_unreadable_state_preserves_every_file_and_releases_lock(self):
        self.config()
        (self.home / "spool").mkdir()
        segment = self.home / "spool/seg-000000000001.jsonl"
        segment.write_bytes(b"preserve this torn tail")
        (self.home / "state.json").write_bytes(b"{")
        # Pre-create lock so even the initial error path can be byte-compared.
        (self.home / "lock").touch(mode=0o600)
        before = self.snapshot()
        for attempt in range(2):
            with self.assertRaisesRegex(RuntimeError, "^state unreadable$"):
                self.spool()
            self.assertEqual(self.snapshot(), before)

    def test_invalid_host_ids_are_rejected(self):
        self.config()
        for host in ("alpha/x", "alpha\n", "ALPHA", "", "a" * 33):
            (self.home / "config.json").write_text(json.dumps({"host_id": host}))
            with self.subTest(host=host), self.assertRaises(ValueError):
                self.spool()
            self.assertFalse((self.home / "state.json").exists())

    def test_fresh_epoch_discards_old_segments_only(self):
        self.config()
        (self.home / "spool").mkdir()
        (self.home / "spool/seg-000000000001.jsonl").write_bytes(b"old\n")
        other = self.home / "spool/keep.txt"
        other.write_bytes(b"keep")
        spool = self.spool()
        self.assertEqual(spool.state["host_seq"], 0)
        self.assertEqual(list((self.home / "spool").glob("seg-*.jsonl")), [])
        self.assertEqual(other.read_bytes(), b"keep")

    def test_reopen_truncates_only_newest_and_recovers_highest_sequence(self):
        self.config()
        spool = self.spool()
        spool.state["host_seq"] = 3
        session = dict(harness="claude", pid=101, session_id="synthetic", name="lane-1", status="idle", version="1.0")
        spool.state["claude"] = {"101:synthetic": session}
        spool.save_state()
        spool.close()
        folder = self.home / "spool"
        older = folder / "seg-000000000004.jsonl"
        older.write_bytes(b'{"host_seq":4}\n')
        newest = folder / "seg-000000000008.jsonl"
        newest.write_bytes(b'{"host_seq":8}\n{"host_seq":9')
        reopened = self.collector.Spool(self.home, "boot-beta")
        self.addCleanup(reopened.close)
        self.assertEqual(newest.read_bytes(), b'{"host_seq":8}\n')
        self.assertEqual(older.read_bytes(), b'{"host_seq":4}\n')
        self.assertEqual(reopened.state["host_seq"], 8)
        self.assertEqual(reopened.state["boot_id"], "boot-beta")
        self.assertEqual(reopened.state["claude"], {"101:synthetic": session})
        self.assertEqual(json.loads((self.home / "state.json").read_text()), reopened.state)


class EmitTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.writer = self.spool()

    def lines(self):
        return [line for path in sorted((self.home / "spool").glob("seg-*.jsonl"))
                for line in path.read_bytes().splitlines(keepends=True)]

    def test_envelope_serialization_rounding_and_recursive_string_cap(self):
        data = {"ok": True, "procs": [{"label": "é" * 201}],
                "sys": {"nested": ["x" * 201]}}
        self.writer.emit("host.sample", data, 1000.1236, 50.0, "inferred", "sampler", "9")
        line = self.lines()[0]
        expected = dict(v=1, kind="host.sample", host_id="alpha", epoch=self.writer.state["epoch"],
                        boot_id="boot-alpha", host_seq=1, ts=1000.124, mono=50.0,
                        provenance="inferred", source={"adapter": "sampler", "version": "9"},
                        data={"ok": True, "procs": [{"label": "é" * 200}],
                              "sys": {"nested": ["x" * 200]}})
        self.assertEqual(line, (json.dumps(expected, separators=(",", ":"),
                                          ensure_ascii=False, allow_nan=False) + "\n").encode())
        self.assertEqual(len(data["procs"][0]["label"]), 201)
        self.assertIs(type(json.loads(line)["mono"]), float)
        self.assertEqual(next((self.home / "spool").glob("seg-*.jsonl")).stat().st_mode & 0o777, 0o600)

    def test_restart_keeps_sequence_and_epoch(self):
        for index in range(3):
            self.writer.emit("heartbeat", {}, 1, 2)
        self.writer.close()
        reopened = self.spool()
        reopened.emit("heartbeat", {}, 1, 2)
        self.assertEqual([json.loads(line)["host_seq"] for line in self.lines()], [1, 2, 3, 4])
        self.assertEqual(reopened.state["epoch"], self.writer.state["epoch"])

    def test_complete_append_ahead_of_saved_sequence_is_not_reused(self):
        self.writer.emit("heartbeat", {}, 1, 2)
        segment = next((self.home / "spool").glob("seg-*.jsonl"))
        extra = json.loads(self.lines()[0])
        extra["host_seq"] = 7
        with segment.open("ab") as stream:
            stream.write((json.dumps(extra) + "\n").encode())
        self.writer.close()
        reopened = self.spool()
        reopened.emit("heartbeat", {}, 1, 2)
        self.assertEqual([json.loads(line)["host_seq"] for line in self.lines()], [1, 7, 8])

    def test_reservation_covers_caller_state_before_append_and_is_atomic(self):
        original = self.collector.os.write
        observed = []
        def write(descriptor, content):
            state = json.loads((self.home / "state.json").read_text())
            observed.append(state)
            self.assertEqual(state["host_seq"], 1)
            self.assertEqual(state["procs"], {"fake": {"label": "lane-1"}})
            return original(descriptor, content)

        self.writer.state["procs"] = {"fake": {"label": "lane-1"}}
        original_replace = self.collector.os.replace
        with ExitStack() as stack:
            replace = stack.enter_context(patch.object(self.collector.os, "replace", wraps=original_replace))
            stack.enter_context(patch.object(self.collector.os, "write", side_effect=write))
            self.writer.emit("heartbeat", {}, 1, 2)
        self.assertTrue(observed)
        self.assertEqual(replace.call_count, 1)
        self.assertEqual(list(self.home.glob(".state-*")), [])

    def test_failed_partial_append_rolls_back_but_does_not_reuse_reservation(self):
        self.writer.emit("heartbeat", {}, 1, 2)
        before = self.lines()
        original = self.collector.os.write
        def fail(descriptor, content):
            original(descriptor, content[:13])
            raise OSError("synthetic disk failure")

        with patch.object(self.collector.os, "write", side_effect=fail):
            with self.assertRaises(OSError):
                self.writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual(self.lines(), before)
        self.assertEqual(json.loads((self.home / "state.json").read_text())["host_seq"], 2)
        self.writer.close()
        reopened = self.spool()
        reopened.emit("heartbeat", {}, 1, 2)
        self.assertEqual([json.loads(line)["host_seq"] for line in self.lines()], [1, 3])

    def test_rollover_exact_boundary_and_oldest_first_pruning(self):
        self.writer.emit("heartbeat", {}, 1, 2)
        size = len(self.lines()[0])
        self.writer.config.update(max_segment_bytes=2 * size, max_segments=2)
        self.writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual(len(list((self.home / "spool").glob("seg-*.jsonl"))), 1)
        for index in range(3):
            self.writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual(sorted(path.name for path in (self.home / "spool").iterdir()),
                         ["seg-000000000003.jsonl", "seg-000000000005.jsonl"])
        self.assertEqual([json.loads(line)["host_seq"] for line in self.lines()], [3, 4, 5])

    def test_bad_kind_oversized_line_and_nonfinite_values_reserve_nothing(self):
        before = self.snapshot()
        for kind, data, now, mono, version in (
            ("gap", {}, 1, 2, "1"), ("collector.reset", {}, 1, 2, "1"),
            ("unknown", {}, 1, 2, "1"),
            ("host.sample", {"procs": [{"label": "v" * 200}] * 1400}, 1, 2, "1"),
            ("heartbeat", {}, float("nan"), 2, "1"),
            ("heartbeat", {}, 1, float("inf"), "1"),
        ):
            with self.subTest(kind=kind, now=now, mono=mono, size=len(version)):
                with self.assertRaises(ValueError):
                    self.writer.emit(kind, data, now, mono, version=version)
                self.assertEqual(self.snapshot(), before)
                self.assertEqual(self.writer.state["host_seq"], 0)

    def test_data_allow_lists_remove_unlisted_fields(self):
        cases = [
            ("heartbeat", {}, {}),
            ("collector.start", {"version": "1", "python": "3.9", "os": "Linux"}, {}),
            ("proc.start", {"pid": 11, "start": 1.0, "tool": "codex", "label": "lane-1"}, {}),
            ("proc.exit", {"pid": 11, "start": 1.0, "tool": "codex", "label": "lane-1"}, {}),
            ("session.start", {"harness": "codex", "session_id": "fake", "version": "9"}, {"pid": 11}),
            ("session.update", {"harness": "claude", "pid": 11, "name": "lane-1"}, {}),
            ("session.end", {"harness": "claude", "pid": 11, "status": "idle"}, {}),
            ("turn.start", {"harness": "codex", "session_id": "fake", "turn_id": "turn-1"}, {"duration_ms": 2}),
            ("turn.end", {"harness": "codex", "session_id": "fake", "turn_id": "turn-1", "duration_ms": 2}, {}),
            ("compaction", {"harness": "codex", "session_id": "fake", "window_number": 2}, {}),
            ("adapter.unsupported", {"adapter": "codex-rollout", "reason": "line too long"}, {}),
            ("token.usage", {"harness": "codex", "total_tokens": 10,
                             "rate_limits": {"primary": {"used_percent": 1.0}}},
             {"rate_limits": {"primary": {"used_percent": 1.0, "extra": "LEAK"},
                              "extra": "LEAK"}}),
            ("host.sample", {"ok": True, "sys": {"cpu_pct": 1.0}}, {}),
        ]
        for kind, expected, extra in cases:
            data = dict(expected, **extra)
            data["cwd"] = "LEAK"
            self.writer.emit(kind, data, 1, 2)
            actual = json.loads(self.lines()[-1])["data"]
            self.assertEqual(actual, expected)
        self.assertNotIn(b"LEAK", b"".join(self.lines()))

    def test_sample_depth_and_size_limits(self):
        nested = "value"
        for index in range(7):
            nested = {"level": nested}
        for data in ({"sys": nested}, {"sys": {str(i): "x" * 200 for i in range(400)}}):
            with self.assertRaises(ValueError):
                self.writer.emit("host.sample", data, 1, 2)
        self.assertEqual(self.writer.state["host_seq"], 0)


if __name__ == "__main__":
    unittest.main()
