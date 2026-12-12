"""Faster refresh and fallback reuse with invented readings and no external IO."""
from contextlib import ExitStack, redirect_stdout
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill/scripts"))
import live
import snapshot
from tests.registry_isolation import isolated_registry


@isolated_registry
class ArrivalTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        for name in ("run", "Popen"):
            self.stack.enter_context(mock.patch.object(
                subprocess, name, side_effect=AssertionError("external operation forbidden")))
        self.stack.enter_context(mock.patch.object(
            snapshot, "probe", side_effect=AssertionError("real probe forbidden")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))

    def test_live_default_and_explicit_override_reach_refresh_loop_and_render(self):
        self.assertEqual(live.EVERY, [5.0])
        for option, expected in (([], 5.0), (["--every", "12"], 12.0)):
            with self.subTest(option=option), ExitStack() as stack:
                stack.enter_context(mock.patch.object(sys, "argv", ["live.py", str(self.temp), *option]))
                stack.enter_context(mock.patch.dict(live.STATE))
                stack.enter_context(mock.patch.object(live, "EVERY", [5.0]))
                stack.enter_context(mock.patch.object(live, "initialize_hub"))
                stack.enter_context(mock.patch.object(live, "refresh"))
                thread = stack.enter_context(mock.patch.object(live.threading, "Thread"))
                server = stack.enter_context(mock.patch.object(live, "QuietServer"))
                stack.enter_context(mock.patch.object(live.accounts_feed, "Feed"))
                stack.enter_context(mock.patch.object(live, "ACCOUNTS"))
                stack.enter_context(redirect_stdout(io.StringIO()))
                self.assertEqual(live.main(), 0)
                self.assertEqual(live.EVERY, [expected])
                thread.assert_called_once_with(target=live.loop, args=(self.temp, expected), daemon=True)
                server.return_value.serve_forever.assert_called_once_with()

    def test_live_loop_uses_five_second_deadline(self):
        with mock.patch.object(live, "refresh") as refresh, \
             mock.patch.object(live.time, "monotonic", side_effect=[100.0, 100.25]), \
             mock.patch.object(live.time, "sleep", side_effect=InterruptedError) as sleep:
            with self.assertRaises(InterruptedError):
                live.loop(self.temp, live.EVERY[0])
        refresh.assert_called_once_with(self.temp)
        sleep.assert_called_once_with(4.75)


@isolated_registry
class FallbackTests(unittest.TestCase):
    def setUp(self):
        ArrivalTests.setUp(self)
        self.stack.enter_context(mock.patch.object(snapshot, "_PROBE_CACHE", {}))

    def config(self, machines=None, folder=None):
        folder = self.temp if folder is None else folder
        folder.mkdir(exist_ok=True)
        (folder / "dashboard.json").write_text(json.dumps({"machines": machines or []}))

    def collect(self, **options):
        return snapshot.collect(self.temp, **options)[1]

    def reading(self, label="lane-1", ok=True):
        return {"ok": ok, "procs": [{"tool": "codex", "label": label, "pids": [7]}]}

    def test_probe_reused_until_exact_fifteen_second_boundary_and_detached(self):
        self.config([{"id": "alpha", "host": "none"}])
        first, second = self.reading(), self.reading("lane-2")
        with mock.patch("time.monotonic", return_value=100.0) as clock, \
             mock.patch.object(snapshot, "probe", side_effect=[first, second]) as probe:
            metrics = self.collect()
            self.assertEqual(metrics["alpha"], first)
            metrics["alpha"]["procs"][0]["pids"].append(9)
            for at in (105.0, 110.0, 114.999):
                clock.return_value = at
                self.assertEqual(self.collect()["alpha"], self.reading())
            self.assertEqual(probe.call_count, 1)
            clock.return_value = 115.0
            self.assertEqual(self.collect()["alpha"], second)
            self.assertEqual(probe.call_count, 2)
            self.assertEqual(first, self.reading())

    def test_cache_hit_returns_a_detached_nested_reading(self):
        self.config([{"id": "alpha", "host": "none"}])
        with mock.patch("time.monotonic", return_value=100.0) as clock, \
             mock.patch.object(snapshot, "probe", return_value=self.reading()) as probe:
            self.collect()
            clock.return_value = 105.0
            hit = self.collect()["alpha"]
            hit["procs"][0]["pids"].append(9)
            hit["procs"][0]["label"] = "changed"
            clock.return_value = 110.0
            self.assertEqual(self.collect()["alpha"], self.reading())
            self.assertEqual(probe.call_count, 1)

    def test_failed_probe_is_reused_without_hammering_a_stopped_machine(self):
        self.config([{"id": "alpha", "host": "none"}])
        with mock.patch("time.monotonic", return_value=100.0) as clock, \
             mock.patch.object(snapshot, "probe", side_effect=[{"ok": False}, self.reading()]) as probe:
            self.assertEqual(self.collect()["alpha"], {"ok": False})
            clock.return_value = 114.999
            self.assertEqual(self.collect()["alpha"], {"ok": False})
            self.assertEqual(probe.call_count, 1)
            clock.return_value = 115.0
            self.assertEqual(self.collect()["alpha"], self.reading())
            self.assertEqual(probe.call_count, 2)

    def test_cache_is_per_machine_target_and_dashboard_and_removed_entries_leave(self):
        machines = [{"id": "alpha", "host": "none"}, {"id": "beta", "host": "none"}]
        self.config(machines)
        with mock.patch("time.monotonic", return_value=100.0), \
             mock.patch.object(snapshot, "probe", return_value=self.reading()) as probe:
            self.assertEqual(set(self.collect()), {"alpha", "beta", "taken"})
            self.assertEqual(probe.call_count, 2)
            self.collect()
            self.assertEqual(probe.call_count, 2)
            self.config([dict(machines[0], host="local"), machines[1]])
            self.collect()
            self.assertEqual(probe.call_count, 3)
            probe.assert_called_with("local", self.temp)
            other = self.temp / "other"
            self.config(machines, folder=other)
            snapshot.collect(other)
            self.assertEqual(probe.call_count, 5)
            self.collect()
            self.assertEqual(probe.call_count, 5)
            snapshot.collect(other)
            self.assertEqual(probe.call_count, 5)
            self.config([])
            self.collect()
            self.config(machines)
            self.collect()
            self.assertEqual(probe.call_count, 7)

    def test_fresh_collector_sample_bypasses_probe_cache_and_fallback_returns_to_cache(self):
        self.config([{"id": "alpha", "host": "none", "collector": {"enabled": True}}])
        view = {"hosts": {"alpha": {"stale": False, "sample_fresh": True,
                "latest_sample": {"ok": True, "cores": 4, "load": [0, 0, 0],
                                  "mem_total": 1000, "procs": []}}}}
        with mock.patch("time.monotonic", return_value=100.0), \
             mock.patch.object(snapshot, "probe", return_value=self.reading()) as probe:
            self.assertEqual(self.collect()["alpha"], self.reading())
            self.assertTrue(self.collect(hub=lambda: ({"alpha": "alpha"}, view))["alpha"]["ok"])
            view["hosts"]["alpha"]["stale"] = True
            self.assertEqual(self.collect(hub=lambda: ({"alpha": "alpha"}, view))["alpha"], self.reading())
            self.assertEqual(probe.call_count, 1)

    def test_probe_reuse_clock_starts_when_slow_probe_finishes(self):
        self.config([{"id": "alpha", "host": "none"}])
        with mock.patch("time.monotonic", return_value=100.0) as clock:
            def slow(host, folder):
                clock.return_value = 120.0
                return self.reading()
            with mock.patch.object(snapshot, "probe", side_effect=slow) as probe:
                self.collect()
                clock.return_value = 130.0
                self.collect()
                self.assertEqual(probe.call_count, 1)
                clock.return_value = 135.0
                self.collect()
                self.assertEqual(probe.call_count, 2)

    def test_different_machines_still_probe_in_parallel(self):
        import threading
        barrier = threading.Barrier(2)
        self.config([{"id": "alpha", "host": "none"}, {"id": "beta", "host": "local"}])
        def probe(host, folder):
            barrier.wait(timeout=3)
            return self.reading(host)
        with mock.patch.object(snapshot, "probe", side_effect=probe):
            metrics = self.collect()
        self.assertEqual(metrics["alpha"], self.reading("none"))
        self.assertEqual(metrics["beta"], self.reading("local"))

    def test_concurrent_collects_share_one_inflight_probe(self):
        from concurrent.futures import ThreadPoolExecutor, TimeoutError
        import threading
        entered, release = threading.Event(), threading.Event()
        self.config([{"id": "alpha", "host": "none"}])
        def probe(host, folder):
            if entered.is_set():
                return self.reading("duplicate")
            entered.set()
            if not release.wait(timeout=3):
                raise AssertionError("fixture probe not released")
            return self.reading()
        with mock.patch.object(snapshot, "probe", side_effect=probe) as fake, \
             ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.collect)
            try:
                self.assertTrue(entered.wait(timeout=3))
                second = pool.submit(self.collect)
                with self.assertRaises(TimeoutError):
                    second.result(timeout=0.1)
            finally:
                release.set()
            results = [f.result(timeout=3) for f in (first, second)]
        self.assertEqual([r["alpha"] for r in results], [self.reading(), self.reading()])
        self.assertEqual(fake.call_count, 1)

    def test_raising_inflight_probe_releases_waiter_to_retry_without_stamping(self):
        from concurrent.futures import ThreadPoolExecutor, TimeoutError
        import threading
        entered, release = threading.Event(), threading.Event()
        workers = set()
        self.config([{"id": "alpha", "host": "none"}])

        def probe(host, folder):
            workers.add(threading.current_thread())
            if not entered.is_set():
                entered.set()
                if not release.wait(timeout=3):
                    raise AssertionError("fixture probe not released")
                raise OSError("fixture read failed")
            cached = snapshot._PROBE_CACHE[(self.temp.resolve(), "alpha", "none")]
            self.assertIsNone(cached.at, "a raised probe must not stamp the entry")
            self.assertIsNone(cached.result)
            return self.reading("retry")

        with mock.patch("time.monotonic", return_value=100.0), \
             mock.patch.object(snapshot, "probe", side_effect=probe) as fake, \
             ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.collect)
            try:
                self.assertTrue(entered.wait(timeout=3))
                second = pool.submit(self.collect)
                with self.assertRaises(TimeoutError):
                    second.result(timeout=0.1)
            finally:
                release.set()
            with self.assertRaisesRegex(OSError, "fixture read failed"):
                first.result(timeout=3)
            self.assertEqual(second.result(timeout=3)["alpha"], self.reading("retry"))
            self.assertEqual(self.collect()["alpha"], self.reading("retry"))
            self.assertEqual(fake.call_count, 2)
        self.assertTrue(all(not thread.is_alive() for thread in workers))

    def test_raising_expired_refresh_keeps_old_stamp_and_next_caller_retries(self):
        self.config([{"id": "alpha", "host": "none"}])
        with mock.patch("time.monotonic", return_value=100.0) as clock, \
             mock.patch.object(snapshot, "probe", side_effect=[
                 self.reading(), OSError("fixture read failed"), self.reading("retry")]) as probe:
            self.assertEqual(self.collect()["alpha"], self.reading())
            clock.return_value = 115.0
            with self.assertRaisesRegex(OSError, "fixture read failed"):
                self.collect()
            cached = snapshot._PROBE_CACHE[(self.temp.resolve(), "alpha", "none")]
            self.assertEqual(cached.at, 100.0, "failed refresh must not reseal stale data")
            self.assertEqual(cached.result, self.reading())
            self.assertEqual(self.collect()["alpha"], self.reading("retry"))
            self.assertEqual(self.collect()["alpha"], self.reading("retry"))
            self.assertEqual(probe.call_count, 3)
