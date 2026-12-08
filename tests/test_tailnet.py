"""Tailnet feed from invented CLI replies only; real commands are forbidden."""
import ast
import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
NOW = 1800009600
MACHINES = [{"id": "lane-1", "host": "alpha"},
            {"id": "lane-2", "host": "none", "collector": {"ssh": "beta", "host_id": "beta"}},
            {"id": "phone", "host": "none", "presence": {"tailscale": "pocket"}}]


def peer(name, **kwargs):
    item = dict(HostName=name, DNSName=name + ".example.test.", Online=True,
                LastSeen="2027-01-15T08:00:00Z", CurAddr="203.0.113.1:1234", Relay="region-a",
                TailscaleIPs=["192.0.2.1"], RxBytes=100, TxBytes=200,
                KeyExpiry="2027-01-17T10:40:00Z", Version="1.90.2")
    item.update(kwargs)
    return item


class TailnetTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.find_spec("tailnet")
        self.assertIsNotNone(spec, "HV1 needs the tailnet reader")
        self.module = __import__("tailnet")
        self.guard = mock.patch("subprocess.Popen", side_effect=AssertionError("external reader"))
        self.guard.start()
        self.addCleanup(self.guard.stop)
        self.calls = []
        self.status = {"Peer": {"a": peer("alpha"), "b": peer("beta", CurAddr=""),
                               "c": peer("pocket", Online=False), "x": peer("unknown")},
                       "Health": ["all good", "cannot reach 203.0.113.8", "peer.example.test unreachable"]}
        self.netcheck = {"UDP": True, "MappingVariesByDestIP": False,
                         "DERPLatency": {"region-b": 20000000, "region-a": 10000000, "region-c": 30000000, "region-d": 40000000}}
        self.serve = {"TCP": {"443": {"HTTPS": True}}, "AllowFunnel": {}}
        self.pong = b"pong from alpha (192.0.2.1) via 203.0.113.4:1234 in 2.5ms\n"

    def runner(self, argv, timeout, max_bytes):
        self.calls.append((argv, timeout, max_bytes))
        args = argv[1:]
        if args == ["status", "--json"]:
            return json.dumps(self.status).encode()
        if args == ["netcheck", "--json"]:
            return json.dumps(self.netcheck).encode()
        if args == ["serve", "status", "--json"]:
            return json.dumps(self.serve).encode()
        if args[:5] == ["ping", "-c", "1", "--timeout", "2s"]:
            self.assertIn(args[5], ("192.0.2.1", "192.0.2.2"))
            self.assertEqual(len(args), 6)
            return self.pong
        self.fail("unexpected tailscale arguments")

    def feed(self, runner=None):
        return self.module.Feed(copy.deepcopy(MACHINES), self.runner if runner is None else runner)

    def test_direct_relay_offline_unknown_peer_and_sanitized_health(self):
        feed = self.feed()
        feed.tick(NOW)
        value = feed.snapshot()
        self.assertEqual(value["at"], NOW)
        self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (True, True))
        self.assertEqual(value["health"], ["all good", "health warning", "health warning"])
        self.assertEqual(value["netcheck"], {"udp": True, "nat": "easy", "relays": [
            {"label": "Relay 1", "ms": 10.0}, {"label": "Relay 2", "ms": 20.0}, {"label": "Relay 3", "ms": 30.0}]})
        rows = value["peers"]
        self.assertEqual([p["machine"] for p in rows], ["lane-1", "lane-2", "phone"])
        self.assertEqual(rows[0], dict(machine="lane-1", online=True, last_seen=1800000000,
            path="direct", relay=None, ms=2.5, rx_bps=0, tx_bps=0, key_expiry_days=2, version="1.90.2"))
        self.assertEqual((rows[1]["path"], rows[1]["relay"], rows[1]["ms"]), ("relay", "Relay 1", None))
        self.assertEqual((rows[2]["path"], rows[2]["relay"], rows[2]["ms"]), ("none", None, None))
        for forbidden in ("203.0.113", "192.0.2", "example.test", "region-", "unknown", "HostName", "TailscaleIPs"):
            self.assertNotIn(forbidden, json.dumps(value))
        rows[0]["machine"] = "mutated"
        self.assertEqual(feed.snapshot()["peers"][0]["machine"], "lane-1")

    def test_independent_timers_sequential_round_robin_ping_and_byte_deltas(self):
        feed = self.feed()
        feed.tick(NOW)
        first_calls = len(self.calls)
        feed.tick(NOW + 4.9)
        self.assertEqual(len(self.calls), first_calls)
        self.status["Peer"]["a"].update(RxBytes=200, TxBytes=450)
        feed.tick(NOW + 5)
        self.assertEqual((feed.snapshot()["peers"][0]["rx_bps"], feed.snapshot()["peers"][0]["tx_bps"]), (20, 50))
        self.status["Peer"]["b"]["TailscaleIPs"] = ["192.0.2.2"]
        self.pong = b"pong from beta (192.0.2.2) via DERP(region-a) in 25ms\n"
        feed.tick(NOW + 30)
        self.assertEqual(feed.snapshot()["peers"][1]["ms"], 25)
        feed.tick(NOW + 60)
        feed.tick(NOW + 300)
        for command, expected in (("status", 5), ("netcheck", 2), ("serve", 3), ("ping", 4)):
            self.assertEqual(sum(args[1] == command for args, _, _ in self.calls), expected)
        pings = [args[-1] for args, _, _ in self.calls if args[1] == "ping"]
        self.assertEqual(pings, ["192.0.2.1", "192.0.2.2", "192.0.2.1", "192.0.2.2"])
        self.status["Peer"]["a"].update(RxBytes=1, TxBytes=2)
        feed.tick(NOW + 305)
        self.assertEqual((feed.snapshot()["peers"][0]["rx_bps"], feed.snapshot()["peers"][0]["tx_bps"]), (0, 0))

    def test_funnel_on_is_not_tailnet_only_and_status_failure_discards_stale_value(self):
        self.serve["AllowFunnel"] = {"alpha.example.test:443": True}
        feed = self.feed()
        feed.tick(NOW)
        self.assertFalse(feed.snapshot()["funnel_off"])
        self.assertFalse(feed.snapshot()["serve_tailnet_only"])
        feed.runner = mock.Mock(side_effect=subprocess.TimeoutExpired("tailscale", 5))
        feed.tick(NOW + 5)
        self.assertIsNone(feed.snapshot())

    def test_missing_binary_malformed_status_and_output_limit_return_null(self):
        for reply in (FileNotFoundError(), OSError(), subprocess.CalledProcessError(1, "tailscale"),
                      b"no json", b"[]", b'{"Peer": []}', b'{"Peer":{"x":null}}',
                      b"{" * (4 * 1024 * 1024 + 1)):
            with self.subTest(reply=type(reply).__name__):
                runner = mock.Mock(side_effect=reply) if isinstance(reply, Exception) else mock.Mock(return_value=reply)
                feed = self.feed(runner)
                feed.tick(NOW)
                self.assertIsNone(feed.snapshot())
                self.assertLessEqual(runner.call_count, 2)

    def test_netcheck_text_fallback_and_unknown_sensor_values(self):
        def runner(argv, **kwargs):
            if argv[1:] == ["netcheck", "--json"]:
                raise subprocess.CalledProcessError(1, argv)
            if argv[1:] == ["netcheck"]:
                return b"Report:\n * UDP: false\n * MappingVariesByDestIP: true\n * DERP latency:\n - region-a: 15ms (Region A)\n"
            return self.runner(argv, **kwargs)
        self.status["Peer"] = {"a": peer("alpha", Version="203.0.113.2", KeyExpiry="never", LastSeen="bad",
                                         RxBytes=True, TxBytes=-1)}
        feed = self.feed(runner)
        feed.tick(NOW)
        value = feed.snapshot()
        self.assertEqual(value["netcheck"], {"udp": False, "nat": "hard", "relays": [{"label": "Relay 1", "ms": 15.0}]})
        self.assertIsNone(value["peers"][0]["version"])
        self.assertIsNone(value["peers"][0]["key_expiry_days"])
        self.assertIsNone(value["peers"][0]["last_seen"])

    def test_ambiguous_mapping_is_dropped_and_self_is_a_configured_peer(self):
        self.status["Self"] = self.status["Peer"].pop("a")
        self.status["Peer"]["duplicate"] = peer("beta")
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual([p["machine"] for p in feed.snapshot()["peers"]], ["lane-1", "phone"])

    def test_unreadable_serve_and_netcheck_never_claim_healthy(self):
        def runner(argv, **kwargs):
            if argv[1] in ("netcheck", "serve"):
                raise subprocess.TimeoutExpired(argv, 5)
            if argv[1] == "ping":
                return b"failed after 2s via 203.0.113.2"
            return self.runner(argv, **kwargs)
        feed = self.feed(runner)
        feed.tick(NOW)
        value = feed.snapshot()
        self.assertFalse(value["funnel_off"])
        self.assertFalse(value["serve_tailnet_only"])
        self.assertEqual(value["netcheck"], {"udp": None, "nat": "unknown", "relays": []})
        self.assertIsNone(value["peers"][0]["ms"])

    def test_privacy_caps_and_hostile_fields(self):
        self.status["Health"] = ["safe " * 40, "user@example.test", "203.0.113.8", "warning"] * 4
        self.status["Peer"]["a"].update(Version="x" * 17, Online="yes", CurAddr=[], Relay={})
        self.status["Peer"]["b"]["TailscaleIPs"] = ["--bad-option"]
        feed = self.feed()
        feed.tick(NOW)
        value = feed.snapshot()
        self.assertEqual(len(value["health"]), 8)
        self.assertTrue(all(len(item) <= 120 for item in value["health"]))
        self.assertIsNone(value["peers"][0]["version"])
        self.assertEqual(value["peers"][0]["path"], "none")
        self.assertFalse(any(args[-1] == "--bad-option" for args, _, _ in self.calls))

    def test_json_netcheck_duration_values_are_nanoseconds(self):
        self.netcheck["DERPLatency"] = {"region-a": 15000000, "region-b": 30000000}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["netcheck"]["relays"], [
            {"label": "Relay 1", "ms": 15.0}, {"label": "Relay 2", "ms": 30.0}])

    def test_runner_output_limit_discards_cached_value(self):
        feed = self.feed()
        feed.tick(NOW)
        self.assertIsNotNone(feed.snapshot())
        feed.runner = mock.Mock(side_effect=self.module.presence.OutputLimit())
        feed.tick(NOW + 5)
        self.assertIsNone(feed.snapshot())

    def test_foreground_funnel_state_is_included_and_malformed_state_is_not_safe(self):
        for foreground in ({"session-1": {"AllowFunnel": {"alpha.example.test:443": True}}},
                           {"session-1": {"AllowFunnel": {"alpha.example.test:443": "yes"}}},
                           ["invalid"]):
            with self.subTest(foreground=foreground):
                self.serve["Foreground"] = foreground
                feed = self.feed()
                feed.tick(NOW)
                self.assertFalse(feed.snapshot()["funnel_off"])
                self.assertFalse(feed.snapshot()["serve_tailnet_only"])

    def test_invalid_relay_names_never_publish_null_labels(self):
        self.netcheck["DERPLatency"] = {"": 1, "x" * 129: 2, "region-a": 10000000}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["netcheck"]["relays"], [{"label": "Relay 1", "ms": 10.0}])

    def test_long_health_is_generic_before_text_checks(self):
        self.status["Health"] = ["a" * 1000]
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["health"], ["health warning"])

    def test_sources_parse_with_python39_grammar(self):
        for name in ("tailnet.py", "hub_store.py", "hub_pull.py", "live.py"):
            ast.parse((ROOT / "skill" / "scripts" / name).read_text(), feature_version=(3, 9))


if __name__ == "__main__":
    unittest.main()
