"""Tailnet feed from invented CLI replies only; real commands are forbidden."""
import ast
import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import threading
import time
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
        self.assertEqual(value["health"], ["Tailscale health warning"])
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
        self.assertIs(feed.snapshot()["funnel_off"], False)
        self.assertIs(feed.snapshot()["serve_tailnet_only"], False)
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

    def test_json_integer_tokens_have_twenty_digit_limit_for_every_command(self):
        for args in (["status", "--json"], ["netcheck", "--json"], ["serve", "status", "--json"]):
            for sign in (b"", b"-"):
                with self.subTest(args=args, negative=bool(sign)):
                    raw = b'{"Peer":{},"ignored":' + sign + b"9" * 20 + b"}"
                    feed = self.feed(mock.Mock(return_value=raw))
                    self.assertEqual(feed._json(args)["ignored"], int(sign + b"9" * 20))
                    feed.runner = mock.Mock(return_value=raw[:-1] + b"9}")
                    with self.assertRaises(ValueError):
                        feed._json(args)

    def test_json_huge_integer_uses_bounded_hook_before_integer_conversion(self):
        raw = b'{"Peer":{},"ignored":' + b"9" * (self.module.MAX_BYTES - 100) + b"}"
        feed = self.feed(mock.Mock(return_value=raw))
        with mock.patch.object(self.module.json, "loads", wraps=json.loads) as loads:
            with self.assertRaises(ValueError):
                feed._json(["status", "--json"])
        hook = loads.call_args.kwargs.get("parse_int")
        self.assertTrue(callable(hook), "integer bound must not depend on interpreter limits")
        self.assertEqual(hook("9" * 20), int("9" * 20))
        for token in ("9" * 21, "-" + "9" * 21, "9" * (self.module.MAX_BYTES - 100)):
            with self.assertRaises(ValueError):
                hook(token)

    def status_failures(self):
        return (FileNotFoundError(), OSError(), subprocess.TimeoutExpired("tailscale", 5),
                subprocess.CalledProcessError(1, "tailscale"), ValueError("invalid"),
                UnicodeError("invalid"), RecursionError(), self.module.presence.OutputLimit(),
                b"no json", b"[]", b'{"Peer": []}', b'{"Peer":{"x":null}}')

    def test_status_failures_clear_safety_flags_immediately(self):
        for failure in self.status_failures():
            with self.subTest(failure=type(failure).__name__):
                feed = self.feed()
                feed.tick(NOW)
                self.assertEqual((feed.funnel_off, feed.serve_only), (True, True))
                feed.runner = (mock.Mock(side_effect=failure) if isinstance(failure, Exception)
                               else mock.Mock(return_value=failure))
                feed.tick(NOW + 5)
                self.assertIsNone(feed.snapshot())
                self.assertEqual((feed.funnel_off, feed.serve_only), (False, False))
                self.assertEqual((feed.due["serve"], feed.due["netcheck"]), (0, 0))
                self.assertEqual((feed.counters, feed.latencies), ({}, {}))
                self.assertEqual(feed.netcheck, {"udp": None, "nat": "unknown", "relays": []})

    def test_status_recovery_refreshes_serve_before_publishing(self):
        feed = self.feed()
        feed.tick(NOW)
        feed.runner = mock.Mock(side_effect=subprocess.TimeoutExpired("tailscale", 5))
        feed.tick(NOW + 5)
        feed.tick(NOW + 10)
        self.serve["AllowFunnel"] = {"alpha.example.test:443": True}
        feed.runner = self.runner
        feed.tick(NOW + 15)
        value = feed.snapshot()
        self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (False, False))
        self.assertEqual(sum(argv[1] == "serve" for argv, _, _ in self.calls), 2)

    def test_status_recovery_refreshes_netcheck_without_waiting_for_timer(self):
        for failure in self.status_failures():
            with self.subTest(failure=type(failure).__name__):
                feed = self.feed()
                feed.tick(NOW)
                feed.runner = (mock.Mock(side_effect=failure) if isinstance(failure, Exception)
                               else mock.Mock(return_value=failure))
                feed.tick(NOW + 5)
                feed.runner = self.runner
                feed.tick(NOW + 10)
                value = feed.snapshot()
                self.assertEqual(value["netcheck"]["udp"], True)
                self.assertEqual([row["ms"] for row in value["netcheck"]["relays"]], [10, 20, 30])
                self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (True, True))
                self.assertEqual((feed.due["serve"], feed.due["netcheck"]), (NOW + 70, NOW + 310))
                self.assertEqual(value["peers"][0]["rx_bps"], 0)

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

    def test_netcheck_text_selects_best_latency_per_unique_region(self):
        text = (b"- region-a: 9ms\n- region-b: 6ms\n- region-c: 4ms\n"
                b"- region-a: 1ms\n" * 1000 +
                b"- region-a: 8ms\n- region-d: 3ms\n- region-b: 2ms\n")
        def runner(argv, **kwargs):
            if argv[1:] == ["netcheck", "--json"]:
                raise subprocess.CalledProcessError(1, argv)
            if argv[1:] == ["netcheck"]:
                return text
            return self.runner(argv, **kwargs)
        feed = self.feed(runner)
        feed.tick(NOW)
        rows = feed.snapshot()["netcheck"]["relays"]
        self.assertEqual(rows, [{"label": "Relay 1", "ms": 1.0},
                                {"label": "Relay 2", "ms": 2.0},
                                {"label": "Relay 3", "ms": 3.0}])
        self.assertEqual([feed.labels[name] for name in ("region-a", "region-b", "region-d")],
                         [row["label"] for row in rows])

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
        self.assertIsNone(value["funnel_off"])
        self.assertIsNone(value["serve_tailnet_only"])
        self.assertEqual(value["netcheck"], {"udp": None, "nat": "unknown", "relays": []})
        self.assertIsNone(value["peers"][0]["ms"])

    def test_privacy_caps_and_hostile_fields(self):
        self.status["Health"] = ["safe " * 40, "user@example.test", "203.0.113.8", "warning"] * 4
        self.status["Peer"]["a"].update(Version="x" * 17, Online="yes", CurAddr=[], Relay={})
        self.status["Peer"]["b"]["TailscaleIPs"] = ["--bad-option"]
        feed = self.feed()
        feed.tick(NOW)
        value = feed.snapshot()
        self.assertEqual(value["health"], ["Tailscale health warning"])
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

    def test_json_netcheck_latency_cannot_exceed_gateway_ms_ceiling(self):
        self.netcheck["DERPLatency"] = {"region-a": 86400000 * 1000000,
            "region-b": 86400000 * 1000000 + 1, "region-c": 1e308, "region-d": 0}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["netcheck"]["relays"], [
            {"label": "Relay 1", "ms": 0.0}, {"label": "Relay 2", "ms": 86400000.0}])

    def test_text_netcheck_latency_cannot_exceed_gateway_ms_ceiling(self):
        def runner(argv, **kwargs):
            if argv[1:] == ["netcheck", "--json"]:
                raise subprocess.CalledProcessError(1, argv)
            if argv[1:] == ["netcheck"]:
                return (b"- region-a: 86400000ms\n- region-b: 86400000.1ms\n"
                        b"- region-c: 99999999999999999999ms\n- region-d: 0ms\n")
            return self.runner(argv, **kwargs)
        feed = self.feed(runner)
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["netcheck"]["relays"], [
            {"label": "Relay 1", "ms": 0.0}, {"label": "Relay 2", "ms": 86400000.0}])

    def test_ping_latency_cannot_exceed_gateway_ms_ceiling(self):
        for duration, expected in (("0", 0), ("2.5", 2.5), ("86400000", 86400000),
                                   ("86400000.1", None), ("9" * 100, None)):
            with self.subTest(duration=duration):
                self.pong = ("pong from alpha via direct in " + duration + "ms\n").encode()
                feed = self.feed()
                feed.tick(NOW)
                self.assertEqual(feed.snapshot()["peers"][0]["ms"], expected)

    def test_runner_output_limit_discards_cached_value(self):
        feed = self.feed()
        feed.tick(NOW)
        self.assertIsNotNone(feed.snapshot())
        feed.runner = mock.Mock(side_effect=self.module.presence.OutputLimit())
        feed.tick(NOW + 5)
        self.assertIsNone(feed.snapshot())

    def test_foreground_funnel_state_is_included_and_malformed_state_is_not_safe(self):
        for foreground, expected in (
                ({"session-1": {"AllowFunnel": {"alpha.example.test:443": True}}}, False),
                ({"session-1": {"AllowFunnel": {"alpha.example.test:443": "yes"}}}, None),
                (["invalid"], None)):
            with self.subTest(foreground=foreground):
                self.serve["Foreground"] = foreground
                feed = self.feed()
                feed.tick(NOW)
                self.assertIs(feed.snapshot()["funnel_off"], expected)
                self.assertIs(feed.snapshot()["serve_tailnet_only"], expected)

    def test_invalid_relay_names_never_publish_null_labels(self):
        self.netcheck["DERPLatency"] = {"": 1, "x" * 129: 2, "region-a": 10000000}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["netcheck"]["relays"], [{"label": "Relay 1", "ms": 10.0}])

    def test_long_health_is_generic_before_text_checks(self):
        self.status["Health"] = ["a" * 1000]
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["health"], ["Tailscale health warning"])

    def test_health_is_only_owned_constants_and_deduplicated(self):
        hostile = ["nodekey:" + "a" * 64, "tskey-auth-invented", "/synthetic/home/.ssh/key",
                   "logged in as person@corp", "cannot reach workstation", "host_.local",
                   "http://localhost:41641/secret", "[::]:41641", "0x7f000001",
                   "2001:db8::1", "aa:bb:cc:dd:ee:ff", "203-0-113-1", "é", "bad\ntext",
                   "x" * 200, "x" * 1000, None, {}, 42]
        self.status["Health"] = hostile + ["not logged in " + "a" * 140,
                                           "not logged in é", "not logged in\n", "not logged in\x00"]
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["health"], ["Tailscale health warning"])
        self.status["Health"] = ["not logged in: private", "key expired: private",
                                 "DERP private trouble", "relay private trouble"] * 4
        feed.tick(NOW + 5)
        self.assertEqual(feed.snapshot()["health"], ["Tailscale not logged in",
            "Tailscale key expired", "Tailscale relay warning"])
        for health in (None, {}, "warning", []):
            self.status["Health"] = health
            feed.tick(feed.due["status"])
            self.assertEqual(feed.snapshot()["health"], [])

    def test_version_publishes_only_strict_numeric_prefix(self):
        cases = [("1.2.3-private.example.test", "1.2.3"), ("0.0.0+private", "0.0.0"),
                 ("1234.1234.1234-suffix", "1234.1234.1234"), ("0001.02.3", "0001.02.3"),
                 ("12345.1.2", None), ("1.12345.2", None), ("1.2.12345", None),
                 ("1.2.3.4", None), ("1.2.3private", None), ("1.2.3\n", None),
                 ("١.2.3", None), (123, None), (None, None)]
        for version, expected in cases:
            with self.subTest(version=version):
                self.status["Peer"]["a"]["Version"] = version
                feed = self.feed()
                feed.tick(NOW)
                self.assertEqual(feed.snapshot()["peers"][0]["version"], expected)

    def test_ping_large_adversarial_line_has_bounded_parse_time(self):
        self.pong = b"pong from a" + b" via b" * 20000 + b"\n"
        feed = self.feed()
        start = time.perf_counter()
        feed._ping([("lane-1", self.status["Peer"]["a"])], NOW)
        elapsed = time.perf_counter() - start
        self.assertLess(elapsed, 2.0)
        self.assertEqual(feed.latencies, {})

    def test_netcheck_large_blank_input_has_bounded_parse_time(self):
        def runner(argv, **kwargs):
            if argv[1:] == ["netcheck", "--json"]:
                raise subprocess.CalledProcessError(1, argv)
            return b"\n" * 100000
        start = time.perf_counter()
        result = self.feed(runner)._netcheck()
        elapsed = time.perf_counter() - start
        self.assertLess(elapsed, 2.0)
        self.assertEqual(result, {"udp": None, "nat": "unknown", "relays": []})

    def test_ping_rejects_scoped_and_nonstring_targets_at_both_boundaries(self):
        for target in ("2001:db8::1%zone", "2001:db8::1%--flag text", 12345, True, None, {}, []):
            with self.subTest(target=target):
                calls = []
                feed = self.feed(lambda argv, **kw: calls.append(argv) or b"")
                with self.assertRaises(ValueError):
                    feed._run(["ping", "-c", "1", "--timeout", "2s", target])
                self.assertEqual(calls, [])

    def test_ping_filters_scoped_and_nonstring_peer_addresses(self):
        for target in ("2001:db8::1%zone", "2001:db8::1%--flag text", 12345, True, None, {}, []):
            with self.subTest(target=target):
                calls = []
                feed = self.feed(lambda argv, **kw: calls.append(argv) or b"")
                item = peer("alpha", TailscaleIPs=[target])
                with mock.patch.object(feed, "_run", side_effect=AssertionError("unsafe target")):
                    feed._ping([("lane-1", item)], NOW)
                self.assertEqual(calls, [])
        for target in ("192.0.2.1", "2001:db8::1"):
            calls = []
            feed = self.feed(lambda argv, **kw: calls.append(argv) or b"pong from x via direct in 1ms")
            feed._ping([("lane-1", peer("alpha", TailscaleIPs=[target]))], NOW)
            self.assertEqual(calls[0][1:], ["ping", "-c", "1", "--timeout", "2s", target])
            self.assertEqual(feed.latencies["lane-1"], (NOW, 1.0))

    def test_serve_unknown_keys_and_wrong_types_fail_closed(self):
        bad = [{"Services": {}}, {"error": "denied"}, {"unknown": False},
               {"TCP": []}, {"TCP": {"443": {"HTTPS": "yes"}}},
               {"TCP": {"443": {"HTTPS": True, "unknown": False}}},
               {"Web": []}, {"Web": {"alpha.example.test:443": {"Handlers": []}}},
               {"Web": {"alpha.example.test:443": {"unknown": {}}}},
               {"AllowFunnel": []}, {"AllowFunnel": {"alpha": 0}},
               {"Foreground": {"task": {"Services": {}}}}]
        for config in bad:
            with self.subTest(config=config):
                self.serve = config
                feed = self.feed()
                feed.tick(NOW)
                self.assertEqual((feed.snapshot()["funnel_off"], feed.snapshot()["serve_tailnet_only"]),
                                 (None, None))
        for config in ({}, {"TCP": {"443": {"HTTPS": True}}, "AllowFunnel": {"alpha": False}},
                       {"Foreground": {"task": {"AllowFunnel": {}}}}):
            self.serve = config
            feed = self.feed()
            feed.tick(NOW)
            self.assertEqual((feed.snapshot()["funnel_off"], feed.snapshot()["serve_tailnet_only"]),
                             (True, True))

    def test_serve_failure_after_success_clears_both_flags(self):
        feed = self.feed()
        feed.tick(NOW)
        self.assertTrue(feed.snapshot()["funnel_off"])
        def runner(argv, **kwargs):
            if argv[1] == "serve":
                raise subprocess.TimeoutExpired(argv, 5)
            return self.runner(argv, **kwargs)
        feed.runner = runner
        feed.tick(NOW + 60)
        self.assertEqual((feed.snapshot()["funnel_off"], feed.snapshot()["serve_tailnet_only"]),
                         (None, None))

    def test_serve_foreground_depth_is_bounded(self):
        for depth, safe in ((8, True), (9, False), (10, False)):
            with self.subTest(depth=depth):
                config = {}
                for _ in range(depth):
                    config = {"Foreground": {"task": config}}
                self.serve = config
                feed = self.feed()
                feed.tick(NOW)
                value = feed.snapshot()
                self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (True if safe else None,) * 2)

    def test_serve_tcp_ports_require_ascii_digits_and_valid_range(self):
        for port in ("0", "70000", "https", "-1", "１", "000001"):
            with self.subTest(port=port):
                self.serve = {"TCP": {port: {"HTTPS": True}}}
                feed = self.feed()
                feed.tick(NOW)
                value = feed.snapshot()
                self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (None, None))
        for port in ("1", "443", "65535"):
            self.serve = {"TCP": {port: {"HTTPS": True}}}
            feed = self.feed()
            feed.tick(NOW)
            self.assertTrue(feed.snapshot()["funnel_off"])

    def test_serve_web_handlers_reject_unknown_and_mistyped_fields(self):
        handlers = [({"AllowFunnel": True}, False), ({"unknown": "text"}, False),
                    ({"Proxy": True}, False), ({"Path": 1}, False), ({"Text": []}, False),
                    ({"Proxy": "http://localhost:8080"}, True), ({"Path": "/synthetic"}, True),
                    ({"Text": "invented"}, True), ({}, True)]
        for handler, safe in handlers:
            with self.subTest(handler=handler):
                self.serve = {"Web": {"alpha.example.test:443": {"Handlers": {"/": handler}}}}
                feed = self.feed()
                feed.tick(NOW)
                value = feed.snapshot()
                self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]),
                                 (True if safe else None,) * 2)

    def test_json_nonfinite_constants_rejected_for_every_command(self):
        commands = (["status", "--json"], ["netcheck", "--json"], ["serve", "status", "--json"])
        for args in commands:
            for token in (b"NaN", b"Infinity", b"-Infinity"):
                with self.subTest(args=args, token=token):
                    raw = b'{"Peer":{},"ignored":' + token + b"}"
                    def runner(argv, **kwargs):
                        return raw if argv[1:] == args else self.runner(argv, **kwargs)
                    feed = self.feed(runner)
                    with self.assertRaises(ValueError):
                        feed._json(args)
                    feed.tick(NOW)
                    value = feed.snapshot()
                    if args[0] == "status":
                        self.assertIsNone(value)
                    elif args[0] == "netcheck":
                        self.assertEqual(value["netcheck"], {"udp": None, "nat": "unknown", "relays": []})
                    else:
                        self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (None, None))

    def test_counter_upper_bound_cannot_create_rates_or_poison_next_sample(self):
        self.assertEqual(self.module._counter(2 ** 63 - 1), 2 ** 63 - 1)
        self.assertIsNone(self.module._counter(2 ** 63))
        for field, rate in (("RxBytes", "rx_bps"), ("TxBytes", "tx_bps")):
            with self.subTest(field=field):
                self.status["Peer"] = {"a": peer("alpha")}
                feed = self.feed()
                feed.tick(NOW)
                self.status["Peer"]["a"][field] = 2 ** 63
                feed.tick(NOW + 5)
                self.assertEqual(feed.snapshot()["peers"][0][rate], 0)
                self.status["Peer"]["a"][field] = 2 ** 63 - 11
                feed.tick(NOW + 10)
                self.assertEqual(feed.snapshot()["peers"][0][rate], 0)
                self.status["Peer"]["a"][field] = 2 ** 63 - 1
                feed.tick(NOW + 15)
                self.assertEqual(feed.snapshot()["peers"][0][rate], 2)

    def test_peer_ping_latency_expires_after_sixty_seconds_without_new_ping(self):
        self.status["Peer"] = {"a": peer("alpha")}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["peers"][0]["ms"], 2.5)
        self.status["Peer"]["a"]["TailscaleIPs"] = []
        feed.tick(NOW + 60)
        self.assertEqual(feed.snapshot()["peers"][0]["ms"], 2.5)
        feed.tick(NOW + 65)
        self.assertIsNone(feed.snapshot()["peers"][0]["ms"])
        matches = feed._matches(self.status)
        self.assertIsNone(feed._build(self.status, matches, NOW - 1)["peers"][0]["ms"])
        self.assertEqual(sum(argv[1] == "ping" for argv, _, _ in self.calls), 1)

    def test_relay_cache_is_bounded_expires_and_keeps_active_labels_stable(self):
        self.netcheck["DERPLatency"] = {}
        self.status["Peer"] = {"a": peer("alpha", CurAddr="", Relay="steady"),
                               "b": peer("beta", CurAddr="", Relay="rotating-0")}
        feed = self.feed()
        feed.tick(NOW)
        stable = feed.snapshot()["peers"][0]["relay"]
        for index in range(1, 501):
            self.status["Peer"]["b"]["Relay"] = "rotating-" + str(index)
            feed.tick(NOW + 5 * index)
            self.assertEqual(feed.snapshot()["peers"][0]["relay"], stable)
            self.assertIsNotNone(feed.snapshot()["peers"][1]["relay"])
            self.assertLessEqual(len(feed.labels), 128)
            self.assertEqual(len(set(feed.labels.values())), len(feed.labels))
        self.status["Peer"] = {}
        feed.tick(NOW + 4000)
        self.assertEqual(feed.labels, {})
        self.status["Peer"] = {"a": peer("alpha", Relay="temporary")}
        feed.tick(NOW + 4010)
        feed.runner = mock.Mock(side_effect=FileNotFoundError())
        feed.tick(NOW + 5000)
        self.assertEqual(feed.labels, {})

    def test_one_peer_cannot_claim_two_configured_machines(self):
        self.status["Peer"] = {"a": peer("alpha", DNSName="beta.example.test.")}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["peers"], [])
        self.assertFalse(any(argv[1] == "ping" for argv, _, _ in self.calls))

    def test_implicit_reserved_names_are_excluded_case_insensitively(self):
        for reserved in ("none", "None", "NONE", "local", "LOCAL", "LocalHost", "LOCALHOST"):
            for field in ("id", "host", "host_id", "ssh"):
                with self.subTest(reserved=reserved, field=field):
                    machine = {"id": "lane-1", "host": "alpha", "collector": {"host_id": "beta", "ssh": "gamma"}}
                    if field in ("host_id", "ssh"):
                        machine["collector"][field] = reserved
                    else:
                        machine[field] = reserved
                    names = self.module._names(machine)
                    self.assertNotIn(reserved.lower(), names)
                    self.assertIn("alpha" if field != "host" else "lane-1", names)
        self.assertEqual(self.module._names({"id": "lane-1", "host": "AlPhA"}), {"lane-1", "alpha"})
        feed = self.module.Feed([{"id": "lane-1", "host": "LOCAL", "collector": {"ssh": "BeTa"}}], self.runner)
        self.status["Peer"] = {"a": peer("local"), "b": peer("BETA")}
        feed.tick(NOW)
        self.assertEqual([row["machine"] for row in feed.snapshot()["peers"]], ["lane-1"])

    def test_valid_json_over_byte_limit_never_reaches_parser(self):
        raw = b'{"Peer":{}}' + b" " * (4 * 1024 * 1024)
        feed = self.feed(mock.Mock(return_value=raw))
        with self.assertRaises(ValueError):
            feed._run(["status", "--json"])
        feed.tick(NOW)
        self.assertIsNone(feed.snapshot())

    def test_runner_rejects_unapproved_commands_before_invocation(self):
        calls = []
        feed = self.feed(lambda argv, **kw: calls.append(argv) or b"{}")
        for args in (["up"], ["serve", "--bg"], ["funnel", "status"],
                     ["status"], ["netcheck", "--json", "extra"],
                     ["ping", "-c", "2", "--timeout", "2s", "192.0.2.1"],
                     ["ping", "-c", "1", "--timeout", "2s", "192.0.2.1", "extra"]):
            with self.subTest(args=args):
                with self.assertRaises(ValueError):
                    feed._run(args)
                self.assertEqual(calls, [])

    def test_every_runner_invocation_has_fixed_deadline_and_byte_limit(self):
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual([(argv[1], timeout, limit) for argv, timeout, limit in self.calls],
                         [("status", 5, 4194304), ("netcheck", 5, 4194304),
                          ("serve", 5, 4194304), ("ping", 3, 4194304)])

    def test_new_netcheck_labels_cannot_evict_labels_still_in_use(self):
        machines = [{"id": "m-" + str(i), "host": "h-" + str(i)} for i in range(127)]
        self.status["Peer"] = {str(i): peer("h-" + str(i), Relay="r-" + str(i), CurAddr="")
                               for i in range(127)}
        self.netcheck["DERPLatency"] = {}
        feed = self.module.Feed(machines, self.runner)
        feed.tick(NOW)
        before = [p["relay"] for p in feed.snapshot()["peers"]]
        self.netcheck["DERPLatency"] = {"new-a": 1000000, "new-b": 2000000, "new-c": 3000000}
        feed.tick(NOW + 300)
        value = feed.snapshot()
        self.assertEqual([p["relay"] for p in value["peers"]], before)
        self.assertEqual(len(value["netcheck"]["relays"]), 1)
        self.assertNotIn(value["netcheck"]["relays"][0]["label"], before)
        self.assertLessEqual(len(feed.labels), 128)

    def test_command_text_overlong_lines_are_ignored_before_token_parsing(self):
        self.pong = b"pong from x via " + b"a" * 3000 + b" in 1ms"
        feed = self.feed()
        feed._ping([("lane-1", self.status["Peer"]["a"])], NOW)
        self.assertEqual(feed.latencies, {})
        def runner(argv, **kwargs):
            if argv[1:] == ["netcheck", "--json"]:
                raise subprocess.CalledProcessError(1, argv)
            return (b" * UDP:" + b" " * 3000 + b"true\n- region-a:" + b" " * 3000 +
                    b"1ms\n * MappingVariesByDestIP: false\n- region-b: 2ms\n")
        self.assertEqual(self.feed(runner)._netcheck(), {"udp": None, "nat": "easy",
            "relays": [{"label": "Relay 1", "ms": 2.0}]})

    def test_sources_parse_with_python39_grammar(self):
        for name in ("tailnet.py", "hub_store.py", "hub_pull.py", "live.py"):
            ast.parse((ROOT / "skill" / "scripts" / name).read_text(), feature_version=(3, 9))

    def test_serve_tcp_handler_field_types_are_exact(self):
        for field, valid in (("HTTP", True), ("HTTP", False), ("TCPForward", "localhost:8080"),
                             ("TerminateTLS", "alpha.example.test")):
            for value, safe in ((valid, True), (1, False), (None, False), ([], False),
                                ("true" if field == "HTTP" else True, False)):
                with self.subTest(field=field, value=value):
                    self.serve = {"TCP": {"443": {field: value}}, "AllowFunnel": {}}
                    feed = self.feed()
                    feed.tick(NOW)
                    snapshot = feed.snapshot()
                    self.assertEqual((snapshot["funnel_off"], snapshot["serve_tailnet_only"]),
                                     (True if safe else None,) * 2)

    def test_peer_relay_name_length_boundary(self):
        self.netcheck["DERPLatency"] = {}
        for length, expected in ((128, "Relay 1"), (129, None)):
            with self.subTest(length=length):
                self.status["Peer"] = {"a": peer("alpha", Relay="r" * length, CurAddr="")}
                feed = self.feed()
                feed.tick(NOW)
                row = feed.snapshot()["peers"][0]
                self.assertEqual(row["relay"], expected)
                self.assertEqual(row["path"], "relay" if expected else "none")
                self.assertEqual(len(feed.labels), 1 if expected else 0)

    def test_netcheck_overlong_fast_region_cannot_evict_third_valid_relay(self):
        self.netcheck["DERPLatency"] = {"region-a": 10000000, "region-b": 20000000,
                                      "region-c": 30000000, "x" * 129: 1}
        feed = self.feed()
        feed.tick(NOW)
        self.assertEqual(feed.snapshot()["netcheck"]["relays"], [
            {"label": "Relay 1", "ms": 10.0}, {"label": "Relay 2", "ms": 20.0},
            {"label": "Relay 3", "ms": 30.0}])
        self.assertNotIn("x" * 129, feed.labels)

    def test_unused_relay_labels_expire_at_six_hundred_seconds(self):
        self.netcheck["DERPLatency"] = {}
        for elapsed in (599, 600):
            with self.subTest(elapsed=elapsed):
                self.status["Peer"] = {"a": peer("alpha", Relay="temporary", CurAddr="")}
                feed = self.feed()
                feed.tick(NOW)
                labels, seen = dict(feed.labels), dict(feed.label_seen)
                self.status["Peer"] = {}
                feed.tick(NOW + elapsed)
                self.assertEqual(feed.labels, labels if elapsed == 599 else {})
                self.assertEqual(feed.label_seen, seen if elapsed == 599 else {})

    def test_ping_requires_nonempty_source_and_route(self):
        for pong in (b"pong from  via direct in 1ms", b"pong from alpha via  in 1ms"):
            with self.subTest(pong=pong):
                self.pong = pong
                feed = self.feed()
                feed.latencies["lane-1"] = (NOW - 1, 20.0)
                feed._ping([("lane-1", peer("alpha"))], NOW)
                self.assertEqual(feed.latencies, {})
        self.pong = b"pong from alpha via direct in 1ms"
        feed._ping([("lane-1", peer("alpha"))], NOW)
        self.assertEqual(feed.latencies, {"lane-1": (NOW, 1.0)})

    def test_offline_peer_has_zero_rates_even_when_counters_increase(self):
        self.status["Peer"] = {"a": peer("alpha")}
        feed = self.feed()
        feed.tick(NOW)
        self.status["Peer"]["a"].update(Online=False, RxBytes=200, TxBytes=450)
        feed.tick(NOW + 5)
        row = feed.snapshot()["peers"][0]
        self.assertEqual((row["rx_bps"], row["tx_bps"], row["path"], row["ms"]), (0, 0, "none", None))

    def test_runner_requires_bytes_before_json_or_text_parsing(self):
        for raw in ("{}", bytearray(b"{}"), memoryview(b"{}"), {}, None, 1):
            with self.subTest(type=type(raw).__name__):
                feed = self.feed(mock.Mock(return_value=raw))
                with self.assertRaisesRegex(ValueError, "tailnet output limit"):
                    feed._run(["status", "--json"])
                self.assertIsNone(feed.binary)

    def test_stopped_tick_is_inert_and_lock_is_released_on_unexpected_error(self):
        feed = self.feed()
        stop = threading.Event()
        stop.set()
        feed.tick(NOW, stop=stop)
        self.assertEqual(self.calls, [])
        self.assertEqual(feed.due, dict.fromkeys(feed.due, 0))
        with mock.patch.object(feed, "_json", side_effect=RuntimeError("invented failure")):
            with self.assertRaises(RuntimeError):
                feed.tick(NOW)
        feed.tick(NOW + 5)
        self.assertIsNotNone(feed.snapshot())

    def test_json_overflowing_float_literals_rejected_for_every_command(self):
        commands = (["status", "--json"], ["netcheck", "--json"], ["serve", "status", "--json"])
        for args in commands:
            for token in (b"1e309", b"-1e309", b"1.8e308", b"-1.8e308", b"9" * 310 + b".0"):
                with self.subTest(args=args, token=token[:12]):
                    raw = b'{"Peer":{},"ignored":' + token + b"}"
                    def runner(argv, **kwargs):
                        return raw if argv[1:] == args else self.runner(argv, **kwargs)
                    feed = self.feed(runner)
                    with self.assertRaisesRegex(ValueError, "non-finite tailnet value"):
                        feed._json(args)
                    feed.tick(NOW)
                    value = feed.snapshot()
                    if args[0] == "status":
                        self.assertIsNone(value)
                    elif args[0] == "netcheck":
                        self.assertEqual(value["netcheck"], {"udp": None, "nat": "unknown", "relays": []})
                    else:
                        self.assertEqual((value["funnel_off"], value["serve_tailnet_only"]), (None, None))

    def test_json_finite_float_literals_keep_their_values(self):
        for token in (b"1.7e308", b"-1.7e308", b"0.0", b"-0.0", b"2.5", b"1e-400"):
            with self.subTest(token=token):
                feed = self.feed(mock.Mock(return_value=b'{"ignored":' + token + b"}"))
                self.assertEqual(feed._json(["status", "--json"])["ignored"], float(token))

    def test_health_stops_scanning_once_all_owned_warnings_are_present(self):
        seen = []
        class CountingHealth(list):
            def __iter__(self):
                for item in super().__iter__():
                    seen.append(item)
                    yield item
        self.status["Health"] = CountingHealth(["generic", "not logged in", "key expired", "derp"] +
                                                ["duplicate"] * 100)
        feed = self.feed()
        value = feed._build(self.status, [], NOW)
        self.assertEqual(value["health"], ["Tailscale health warning", "Tailscale not logged in",
                                          "Tailscale key expired", "Tailscale relay warning"])
        self.assertEqual(len(seen), 4)

    def test_stop_during_a_poll_resets_timers_flags_rates_and_caches(self):
        # HV-196F2-F5: an abandoned poll must not seed the next run (HZ-X: the reset block in tick()'s finally).
        stop = threading.Event()
        calls = []
        def runner(argv, timeout, max_bytes):
            calls.append(argv)
            if len(calls) > first:
                stop.set()
            return self.runner(argv, timeout, max_bytes)
        feed = self.feed(runner)
        first = 10 ** 6
        feed.tick(NOW)
        self.status["Peer"]["a"].update(RxBytes=200, TxBytes=450)
        feed.tick(NOW + 5)
        self.assertTrue(feed.counters and feed.latencies and feed.netcheck["relays"])
        self.assertEqual((feed.funnel_off, feed.serve_only), (True, True))
        self.assertTrue(all(feed.due.values()))
        first = len(calls)
        feed.tick(NOW + 400, stop=stop)
        self.assertTrue(stop.is_set())
        self.assertEqual(feed.due, dict.fromkeys(feed.due, 0))
        self.assertEqual((feed.funnel_off, feed.serve_only), (False, False))
        self.assertEqual(feed.counters, {})
        self.assertEqual(feed.latencies, {})
        self.assertEqual(feed.netcheck, {"udp": None, "nat": "unknown", "relays": []})

    def test_a_poll_that_was_not_stopped_keeps_its_state(self):
        feed = self.feed()
        feed.tick(NOW, stop=threading.Event())
        self.assertTrue(all(feed.due.values()))
        self.assertEqual((feed.funnel_off, feed.serve_only), (True, True))
        self.assertTrue(feed.counters and feed.latencies and feed.netcheck["relays"])

    def test_machine_ids_outside_the_lowercase_hyphen_pattern_are_dropped(self):
        ok32 = "a" * 32
        machines = [{"id": name, "host": "none"} for name in
                    ("lane-1", ok32, "a" * 33, "", "Upper", "under_score", "dot.ted", "sp ace", "tail\n")]
        machines += [{"id": 7, "host": "none"}, {"id": None, "host": "none"}, {"host": "none"}]
        self.status["Peer"] = {"a": peer("lane-1"), "b": peer(ok32)}
        feed = self.module.Feed(machines, self.runner)
        self.assertEqual([name for name, _ in feed.machines], ["lane-1", ok32])
        feed.tick(NOW)
        self.assertEqual([row["machine"] for row in feed.snapshot()["peers"]], ["lane-1", ok32])

    def test_key_expiry_days_floor_at_zero_and_count_whole_days(self):
        self.status["Peer"] = {"a": peer("alpha")}
        for delta, days in ((-86400, 0), (-1, 0), (0, 0), (86399, 0), (86400, 1), (172799, 1), (172800, 2)):
            with self.subTest(delta=delta):
                stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW + delta))
                self.status["Peer"]["a"]["KeyExpiry"] = stamp
                row = self.feed()._build(self.status, self.feed()._matches(self.status), NOW)["peers"][0]
                self.assertEqual(row["key_expiry_days"], days)


if __name__ == "__main__":
    unittest.main()
