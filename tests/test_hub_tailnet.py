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

    def test_existing_loop_ticks_tailnet_beside_collector_and_survives_poll_failure(self):
        store = hub_store.Store(self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        puller = hub_pull.Puller(store, [], mock.Mock(), clock=lambda: 1000)
        feed = tailnet.Feed([], runner=mock.Mock(return_value=b'{"Peer":{}}'))
        puller.tailnet = feed
        stop = threading.Event()
        def wake(delay):
            stop.set()
        with mock.patch.object(puller.wake, "wait", side_effect=wake):
            puller.run(stop)
        self.assertIsNotNone(feed.snapshot())
        stop.clear()
        with mock.patch.object(feed, "tick", side_effect=ValueError("private detail")):
            with mock.patch.object(puller.wake, "wait", side_effect=wake):
                puller.run(stop)
        self.assertTrue(stop.is_set())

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
