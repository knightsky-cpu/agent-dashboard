"""DV1 deployment projections from invented envelopes; no probe or network."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest import mock

from tests import test_hub_store as baseline
from tests import test_hub_routes as routes


class DeployTests(unittest.TestCase):
    setUp = baseline.StoreTests.setUp
    open_store = baseline.StoreTests.open_store
    event = baseline.StoreTests.event
    header = baseline.StoreTests.header
    ingest = baseline.StoreTests.ingest
    bodies = baseline.StoreTests.bodies
    def start(self, seq=1, code="012345abcdef", **changes):
        return self.event(seq, "collector.start", {"version": code, "python": "3.9", "os": "Linux"}, **changes)

    def session(self, seq, harness="claude", version="2.10.1", kind="session.start", **changes):
        return self.event(seq, kind, {"harness": harness, "version": version, "pid": 123,
                                     "session_id": "invented-session", "name": "ignored-name",
                                     "status": "ignored-status", "extra": "discarded"}, **changes)

    def test_collector_versions_accept_only_exact_fingerprint_unknown_and_legacy(self):
        store = self.open_store()
        valid = ("012345abcdef", "abcdef012345", "000000000000", "unknown", "1")
        invalid = ("", "012345abcde", "012345abcdef0", "ABCDEF012345", "012345abcdeg",
                   "012345abcdef\n", " 012345abcdef", "unknown\n", "Unknown", "11",
                   "٠١٢٣٤٥abcdef", 1, None, True)
        for seq, code in enumerate(valid + invalid, 1):
            with self.subTest(code=code):
                self.assertEqual(self.ingest(store, [self.start(seq, code)], self.header(last=seq),
                                             since=seq - 1),
                                 (1, 0, False) if code in valid else (0, 1, False))
        self.assertEqual([e["data"]["version"] for e in self.bodies(store)], list(valid))

    def test_newest_collector_per_host_ignores_late_duplicate_and_host_clocks(self):
        store = self.open_store()
        self.ingest(store, [self.start(4, ts=1)], self.header(last=4), now=120)
        self.ingest(store, [self.start(2, "1", ts=9999)], self.header(last=4), now=130)
        self.ingest(store, [self.start(4, "unknown")], self.header(last=4), now=140)
        header = dict(self.header(), host_id="bravo")
        store.ingest("bravo", header, [json.dumps(self.start(code="1", host_id="bravo"))], 0, 150)
        hosts = store.snapshot(160, 3)["hosts"]
        self.assertEqual(hosts["alpha"].get("collector"),
                         {"code": "012345abcdef", "python": "3.9", "os": "Linux", "started_at": 120})
        self.assertEqual(hosts["bravo"].get("collector"),
                         {"code": "1", "python": "3.9", "os": "Linux", "started_at": 150})
        self.ingest(store, [self.start(5, "unknown")], self.header(last=5), since=4, now=170)
        self.assertEqual(store.snapshot(170, 3)["hosts"]["alpha"]["collector"]["code"], "unknown")

    def test_harness_newest_nonempty_per_host_and_harness_with_minimal_projection(self):
        store = self.open_store()
        self.ingest(store, [self.session(5, version="2.10.1"), self.session(6, "codex", "0.100")],
                    self.header(last=6), now=120)
        self.ingest(store, [self.session(2, version="9.0", ts=9999),
                            self.session(3, "codex", "9.0", ts=9999)], self.header(last=6), now=130)
        self.ingest(store, [self.session(7, version="", kind="session.update"),
                            self.session(8, version="9.0", kind="session.end")],
                    self.header(last=8), since=6, now=140)
        header = dict(self.header(), host_id="bravo")
        store.ingest("bravo", header, [json.dumps(self.session(1, version="1.0", host_id="bravo"))], 0, 150)
        expected = {"claude": {"version": "2.10.1", "seen_at": 120},
                    "codex": {"version": "0.100", "seen_at": 120}}
        self.assertEqual(store.snapshot(160, 3)["hosts"]["alpha"].get("harness"), expected)
        self.assertEqual(store.snapshot(160, 3)["hosts"]["bravo"].get("harness"),
                         {"claude": {"version": "1.0", "seen_at": 150}})
        self.ingest(store, [self.session(9, version="2.11", kind="session.update")],
                    self.header(last=9), since=8, now=170)
        expected["claude"] = {"version": "2.11", "seen_at": 170}
        self.assertEqual(store.snapshot(170, 3)["hosts"]["alpha"]["harness"], expected)
        # Only the deployment projection is new durable state; event history is unchanged.
        bodies = [json.loads(r[0]) for r in store.db.execute("SELECT body FROM latest_deploy")]
        self.assertTrue(bodies)
        for body in bodies:
            self.assertEqual(set(body), {"version", "seen_at"})

    def test_unsupported_session_contract_stays_refused_and_cleaned_version_is_used(self):
        store = self.open_store()
        for seq, event in enumerate((self.session(1, "codex", kind="session.update"),
                                     self.session(2, "agy")), 1):
            self.assertEqual(self.ingest(store, [event], self.header(last=seq), since=seq - 1),
                             (0, 1, False))
        self.ingest(store, [self.session(3, version="v" * 250)], self.header(last=3), since=2, now=120)
        self.assertEqual(store.snapshot(120, 3)["hosts"]["alpha"].get("harness"),
                         {"claude": {"version": "v" * 200, "seen_at": 120}})

    def test_projection_survives_restart_prune_and_new_epoch_accepts_lower_sequence(self):
        path = self.temp / "state" / "hub.sqlite"
        store = self.open_store(path)
        self.ingest(store, [self.start(8), self.session(9)], self.header(last=9), now=120)
        before = store.snapshot(120, 3)["hosts"]["alpha"]
        reopened = self.open_store(path)
        reopened.prune(4000000)
        after = reopened.snapshot(4000000, 3)["hosts"]["alpha"]
        self.assertIsNotNone(before.get("collector"))
        self.assertEqual(after.get("collector"), before["collector"])
        self.assertEqual(after.get("harness"), before["harness"])
        epoch = "b" * 32
        self.ingest(reopened, [self.start(1, "1", epoch=epoch), self.session(2, version="3.0", epoch=epoch)],
                    self.header(last=2, epoch=epoch), now=160)
        host = reopened.snapshot(160, 3)["hosts"]["alpha"]
        self.assertEqual(host["collector"]["code"], "1")
        self.assertEqual(host["harness"], {"claude": {"version": "3.0", "seen_at": 160}})
        host["harness"]["claude"]["version"] = "mutated"
        self.assertEqual(reopened.snapshot(160, 3)["hosts"]["alpha"]["harness"]["claude"]["version"], "3.0")

    def test_hub_expectation_computed_once_at_start_from_own_scripts(self):
        self.assertTrue(hasattr(self.module, "collector_code"), "hub needs shared fingerprint")
        with mock.patch.object(self.module, "collector_code", return_value="abcdef012345") as code:
            store = self.open_store()
            self.assertEqual(store.snapshot(100, 3).get("deploy"), {"collector_code": "abcdef012345"})
            self.assertEqual(store.snapshot(101, 3).get("deploy"), {"collector_code": "abcdef012345"})
        code.assert_called_once_with(Path(self.module.__file__).resolve().parent)

    def test_symlinked_hub_uses_real_install_folder(self):
        root = self.temp / "install"
        root.mkdir()
        script = root / "hub_store.py"
        script.write_bytes(b"invented script")
        link = self.temp / "hub-link.py"
        link.symlink_to(script)
        with mock.patch.object(self.module, "__file__", str(link)):
            with mock.patch.object(self.module, "collector_code", return_value="abcdef012345") as code:
                self.open_store()
        code.assert_called_once_with(root.resolve())

    def test_two_step_epoch_reset_preserves_other_host_projection_and_watermarks(self):
        store = self.open_store()
        self.ingest(store, [self.start(8), self.session(9), self.session(10, "codex", "0.100")],
                    self.header(last=10), now=120)
        bravo = [self.start(18, host_id="bravo"), self.session(19, host_id="bravo"),
                 self.session(20, "codex", "0.100", host_id="bravo")]
        header = dict(self.header(last=20), host_id="bravo")
        self.assertEqual(store.ingest("bravo", header, [json.dumps(e) for e in bravo], 0, 130), (3, 0, False))
        before = store.snapshot(130, 3)["hosts"]
        watermarks = lambda: {row["component"]: row["host_seq"] for row in store.db.execute(
            "SELECT component, host_seq FROM latest_deploy WHERE host_id = 'bravo'")}
        expected = {"collector": 18, "claude": 19, "codex": 20}
        self.assertEqual(watermarks(), expected)
        # Remove duplicate-event protection so an older replay tests the projection guard itself.
        store.prune(4000000)
        epoch = "b" * 32
        fresh = [self.start(1, "1", epoch=epoch), self.session(2, version="3.0", epoch=epoch),
                 self.session(3, "codex", "0.200", epoch=epoch)]
        new_header = self.header(last=3, epoch=epoch)
        self.assertEqual(self.ingest(store, fresh, new_header, since=10, now=140), (0, 0, True))
        reset = store.snapshot(140, 3)["hosts"]
        for host in ("alpha", "bravo"):
            for key in ("collector", "harness"):
                self.assertEqual(reset[host][key], before[host][key])
        self.assertEqual([row[0] for row in store.db.execute(
            "SELECT host_seq FROM latest_deploy WHERE host_id = 'alpha'")], [0, 0, 0])
        self.assertEqual(watermarks(), expected)
        self.assertEqual(self.ingest(store, fresh, new_header, since=0, now=150), (3, 0, False))
        old = [self.start(4, "1", host_id="bravo"), self.session(5, version="9.0", host_id="bravo"),
               self.session(6, "codex", "9.0", host_id="bravo")]
        self.assertEqual(store.ingest("bravo", header, [json.dumps(e) for e in old], 0, 160), (3, 0, False))
        hosts = store.snapshot(160, 3)["hosts"]
        self.assertEqual(hosts["alpha"]["collector"]["code"], "1")
        self.assertEqual(hosts["alpha"]["harness"], {"claude": {"version": "3.0", "seen_at": 150},
                                                   "codex": {"version": "0.200", "seen_at": 150}})
        for key in ("collector", "harness"):
            self.assertEqual(hosts["bravo"][key], before["bravo"][key])
        self.assertEqual(watermarks(), expected)

    def test_pruned_history_replay_does_not_replace_equal_sequence_or_ingest_times(self):
        store = self.open_store()
        self.ingest(store, [self.start(1), self.session(2)], self.header(last=2), now=120)
        store.prune(4000000)
        self.ingest(store, [self.start(1, "1"), self.session(2, version="9.0")],
                    self.header(last=2), now=4000001)
        host = store.snapshot(4000001, 3)["hosts"]["alpha"]
        self.assertEqual(host["collector"], {"code": "012345abcdef", "python": "3.9", "os": "Linux", "started_at": 120})
        self.assertEqual(host["harness"], {"claude": {"version": "2.10.1", "seen_at": 120}})


class DeployRouteTests(unittest.TestCase):
    setUp = routes.HubRouteTests.setUp
    hub = routes.HubRouteTests.hub
    store = routes.HubRouteTests.store
    ingest = routes.HubRouteTests.ingest
    handler = routes.HubRouteTests.handler
    assert_status = routes.HubRouteTests.assert_status
    def test_deploy_snapshot_is_served_behind_existing_host_and_key_checks(self):
        store = self.hub()
        self.ingest(store, kind="collector.start", data={"version": "abcdef012345", "python": "3.9", "os": "Darwin"})
        for key, host, status in ((True, "alpha", 200), (False, "alpha", 404), (True, "other", 404)):
            handler = self.handler("/snapshot", key=key, host=host)
            handler.do_GET()
            self.assert_status(handler, status)
            if status == 200:
                body = json.loads(handler.wfile.getvalue())
                self.assertRegex(body.get("deploy", {}).get("collector_code", ""), r"^[0-9a-f]{12}$")
                self.assertEqual(body["hosts"]["alpha"].get("collector"),
                                 {"code": "abcdef012345", "python": "3.9", "os": "Darwin", "started_at": 100})
                self.assertEqual(body["hosts"]["alpha"].get("harness"), {})
