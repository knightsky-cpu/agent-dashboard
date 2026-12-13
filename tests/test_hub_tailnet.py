"""Hub-loop and HTTP boundaries using only invented tailnet data."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import hub_pull
import hub_store
import live
import tailnet
from tests.registry_isolation import isolated_registry


@isolated_registry
class HubTailnetTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        for name in ("subprocess.Popen", "subprocess.run", "snapshot.probe"):
            self.stack.enter_context(mock.patch(name, side_effect=AssertionError("external reader")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.machine = {"id": "lane-1", "host": "alpha", "collector": {"enabled": True, "ssh": "alpha"}}
        (self.temp / "dashboard.json").write_text(json.dumps({"machines": [self.machine]}))
        self.stack.enter_context(mock.patch.dict(live.STATE, hub=None, key="invented-key", hosts={"alpha"}))

    def test_startup_attaches_feed_from_full_machine_configuration_without_running_it(self):
        store, puller = live.start_hub(self.temp, mock.Mock(), mock.Mock())
        self.addCleanup(store.db.close)
        self.assertIsInstance(getattr(puller, "tailnet", None), tailnet.Feed)
        self.assertIsNone(puller.tailnet.snapshot())
        self.assertEqual(puller.tailnet.machines, [("lane-1", {"alpha", "lane-1"})])

    def test_tailnet_timer_survives_poll_failure_and_publishes_next_reading(self):
        puller = hub_pull.Puller(mock.Mock(), [], mock.Mock(), clock=lambda: 1000)
        feed = tailnet.Feed([], runner=mock.Mock(return_value=b'{"Peer":{}}'))
        puller.tailnet = feed
        stop = threading.Event()
        original = feed.tick
        ticks, waits = [], []
        def tick(now, stop=None):
            ticks.append(now)
            if len(ticks) == 1:
                raise ValueError("invented failure")
            original(now, stop=stop)
        def wait(delay):
            waits.append(delay)
            if len(waits) == 2:
                stop.set()
        with mock.patch.object(feed, "tick", side_effect=tick):
            with mock.patch.object(stop, "wait", side_effect=wait):
                puller._tailnet_worker(stop)
        self.assertEqual(ticks, [1000, 1000])
        self.assertEqual(waits, [0.5, 0.5])
        self.assertIsNotNone(feed.snapshot())

    def test_blocked_tailnet_reader_does_not_stall_collector_loop_or_stop(self):
        store = hub_store.Store(self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        entered, release, done = threading.Event(), threading.Event(), threading.Event()
        def slow_reader(argv, **kwargs):
            entered.set()
            if not release.wait(3):
                raise TimeoutError("invented slow reader")
            return b'{"Peer":{}}'
        puller = hub_pull.Puller(store, [], mock.Mock(), clock=lambda: 1000)
        feed = tailnet.Feed([], slow_reader)
        puller.tailnet = feed
        stop = threading.Event()
        iterations = []
        def schedule(now):
            iterations.append(now)
            return 0.5
        def wake(delay):
            entered.wait(1)
            if len(iterations) >= 2:
                stop.set()
        def run():
            try:
                puller.run(stop)
            finally:
                done.set()
        thread = threading.Thread(target=run)
        try:
            with mock.patch.object(puller, "tick", side_effect=schedule):
                with mock.patch.object(puller.wake, "wait", side_effect=wake):
                    thread.start()
                    self.assertTrue(entered.wait(1))
                    self.assertTrue(done.wait(1), "tailnet blocked the collector scheduling loop")
                    self.assertGreaterEqual(len(iterations), 2)
                    self.assertIsNone(feed.snapshot())
        finally:
            stop.set()
            release.set()
            thread.join(3)
            worker = getattr(puller, "tailnet_thread", None)
            if worker is not None:
                worker.join(3)
        self.assertFalse(thread.is_alive())
        self.assertIsNone(feed.snapshot())

    def test_refresh_publishes_cached_tailnet_preserves_config_and_never_runs_cli(self):
        feed = tailnet.Feed([], runner=mock.Mock(return_value=b'{"Peer":{}}'))
        feed.tick(1000)
        puller = hub_pull.Puller(mock.Mock(), [], mock.Mock())
        puller.tailnet = feed
        network = {"label": "synthetic"}
        data = {"machines": [], "network": network}
        with mock.patch.dict(live.STATE, hub=(mock.Mock(), puller)):
            with mock.patch.object(live, "collect", return_value=(data, {"taken": 1000})):
                with mock.patch.object(live, "render", return_value="page"):
                    feed.runner = mock.Mock(side_effect=AssertionError("CLI during refresh"))
                    live.refresh(self.temp)
                    payload = live.STATE["payload"]
        value = json.loads(payload)["network"]
        self.assertEqual(value["label"], "synthetic")
        self.assertIn("tailnet", value)
        self.assertEqual(value["tailnet"], feed.snapshot())
        self.assertEqual(network, {"label": "synthetic"})

    def test_each_run_starts_worker_bound_to_its_stop_while_previous_worker_exits(self):
        puller = hub_pull.Puller(mock.Mock(), [], mock.Mock(), clock=lambda: 1000)
        first_entered, second_entered, release_first = (threading.Event() for _ in range(3))
        stop1, stop2 = threading.Event(), threading.Event()
        workers, stops = [], []
        original = puller._tailnet_worker
        def worker(stop):
            workers.append(threading.current_thread())
            stops.append(stop)
            original(stop)
        def tick(now, stop=None):
            if threading.current_thread() is workers[0]:
                first_entered.set()
                if not release_first.wait(3):
                    raise TimeoutError("invented slow tick")
            else:
                second_entered.set()
        puller.tailnet = mock.Mock(tick=tick)
        def finish_first(delay):
            self.assertTrue(first_entered.wait(1))
            stop1.set()
        def finish_second(delay):
            started = second_entered.wait(1)
            stop2.set()
            self.assertTrue(started, "new run has no tailnet worker")
        try:
            with mock.patch.object(puller, "_tailnet_worker", side_effect=worker):
                with mock.patch.object(puller.wake, "wait", side_effect=finish_first):
                    puller.run(stop1)
                self.assertTrue(workers[0].is_alive())
                with mock.patch.object(puller.wake, "wait", side_effect=finish_second):
                    puller.run(stop2)
            self.assertEqual(stops, [stop1, stop2])
            self.assertEqual(len(workers), 2)
            self.assertIsNot(workers[0], workers[1])
            workers[1].join(1)
            self.assertFalse(workers[1].is_alive())
            self.assertTrue(workers[0].is_alive(), "old worker did not remain blocked")
            self.assertIs(puller.tailnet_thread, workers[1])
        finally:
            stop1.set()
            stop2.set()
            release_first.set()
            for thread in workers:
                thread.join(3)
        self.assertTrue(all(not thread.is_alive() for thread in workers))

    def test_real_feed_skips_overlapping_run_and_stopped_run_cannot_publish(self):
        for failure in (True, False):
            with self.subTest(status_failure=failure):
                entered, release = threading.Event(), threading.Event()
                stop1, stop2 = threading.Event(), threading.Event()
                calls, errors = [], []
                snapshots, snapshot_done = [], threading.Event()
                clock = [2000]
                def reader(argv, **kwargs):
                    calls.append((threading.current_thread(), argv[1:]))
                    if threading.current_thread() is first:
                        if argv[1:] == ["serve", "status", "--json"]:
                            entered.set()
                            if not release.wait(3):
                                raise TimeoutError("invented blocked serve")
                            return b'{"AllowFunnel":{}}'
                    elif argv[1:] == ["status", "--json"] and failure:
                        raise TimeoutError("invented status failure")
                    elif argv[1:] == ["serve", "status", "--json"]:
                        return b'{"AllowFunnel":{"alpha.example.test:443":true}}'
                    return b'{"Peer":{}}'
                puller = hub_pull.Puller(mock.Mock(), [], mock.Mock(), clock=lambda: clock[0])
                feed = tailnet.Feed([], reader)
                puller.tailnet = feed
                def worker(stop):
                    try:
                        puller._tailnet_worker(stop)
                    except BaseException as error:
                        errors.append(error)
                first = threading.Thread(target=worker, args=(stop1,))
                second = threading.Thread(target=worker, args=(stop2,))
                def snapshot():
                    snapshots.append(feed.snapshot())
                    snapshot_done.set()
                observer = threading.Thread(target=snapshot)
                try:
                    with mock.patch.object(stop2, "wait", side_effect=lambda _: stop2.set()):
                        first.start()
                        self.assertTrue(entered.wait(1))
                        before_due = dict(feed.due)
                        before_calls = list(calls)
                        stop1.set()
                        clock[0] = 2065
                        second.start()
                        second.join(1)
                        self.assertFalse(second.is_alive(), "overlap queued behind the old tick")
                        self.assertEqual(calls, before_calls, "overlap invoked a concurrent CLI read")
                        self.assertEqual(feed.due, before_due, "skipped tick mutated timers")
                        observer.start()
                        self.assertTrue(snapshot_done.wait(1), "snapshot waited for blocked CLI")
                        self.assertEqual(snapshots, [None])
                finally:
                    stop1.set()
                    stop2.set()
                    release.set()
                    first.join(3)
                    if second.ident is not None:
                        second.join(3)
                    if observer.ident is not None:
                        observer.join(3)
                self.assertFalse(first.is_alive())
                self.assertFalse(observer.is_alive())
                self.assertEqual(errors, [])
                self.assertIsNone(feed.snapshot(), "stopped worker published its old safe reading")
                feed.tick(2070)
                if failure:
                    self.assertIsNone(feed.snapshot())
                else:
                    self.assertEqual(feed.snapshot()["at"], 2070)
                    self.assertIs(feed.snapshot()["funnel_off"], False)
                    self.assertIs(feed.snapshot()["serve_tailnet_only"], False)

    def test_stopped_worker_preserves_snapshot_on_success_and_failure_paths(self):
        for command, failure in (("status", False), ("status", True),
                                 ("netcheck", False), ("serve", False), ("ping", False)):
            with self.subTest(command=command, failure=failure):
                stop = threading.Event()
                armed = [False]
                def reader(argv, **kwargs):
                    if armed[0] and argv[1] == command:
                        stop.set()
                        if failure:
                            raise TimeoutError("invented stopped status failure")
                    if argv[1] == "status":
                        return (b'{"Peer":{"a":{"HostName":"alpha","Online":true,'
                                b'"TailscaleIPs":["192.0.2.1"]}}}')
                    return b'{}'
                feed = tailnet.Feed([self.machine], reader)
                feed.tick(2000)
                before = feed.snapshot()
                armed[0] = True
                puller = hub_pull.Puller(mock.Mock(), [], mock.Mock(), clock=lambda: 2300)
                puller.tailnet = feed
                puller._tailnet_worker(stop)
                self.assertTrue(stop.is_set())
                self.assertEqual(feed.snapshot(), before, "stopped tick changed the published snapshot")

    def test_refresh_without_hub_has_null_tailnet(self):
        for network in (None, {"label": "synthetic"}):
            with self.subTest(network=network):
                with mock.patch.object(live, "collect", return_value=({"machines": [], "network": network}, {"taken": 1000})):
                    with mock.patch.object(live, "render", return_value="page"):
                        live.refresh(self.temp)
                self.assertIsInstance(json.loads(live.STATE["payload"])["network"], dict)
                self.assertIn("tailnet", json.loads(live.STATE["payload"])["network"])
                self.assertIsNone(json.loads(live.STATE["payload"])["network"]["tailnet"])

    def handler(self, path, host="alpha", key="invented-key"):
        handler = live.Handler.__new__(live.Handler)
        handler.path = path + "?k=" + key
        handler.headers = {"Host": host}
        handler.wfile = io.BytesIO()
        handler.send_error = mock.Mock()
        handler.send_response = mock.Mock()
        handler.send_header = mock.Mock()
        handler.end_headers = mock.Mock()
        return handler

    def test_network_get_route_keeps_host_and_key_gates(self):
        for host, key, status in (("alpha", "invented-key", 200), ("beta", "invented-key", 404), ("alpha", "wrong", 404)):
            with self.subTest(host=host, key=key):
                handler = self.handler("/view/network", host, key)
                handler.do_GET()
                if status == 200:
                    handler.send_response.assert_called_once_with(200)
                    self.assertIn(b'data-view="network"', handler.wfile.getvalue())
                else:
                    handler.send_error.assert_called_once_with(404)


if __name__ == "__main__":
    unittest.main()
