"""Sample-backed snapshots with invented data, guarded probes and no sockets."""
import contextlib
import copy
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import snapshot
import live
import hub_pull
import hub_store


class HubSampleTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        targets = ["snapshot.probe"]
        if self._testMethodName != "test_standalone_cli_never_loads_sqlite_or_creates_state":
            targets += ["snapshot.subprocess.run", "subprocess.Popen", "subprocess.run"]
        for target in targets:
            self.stack.enter_context(mock.patch(
                target, side_effect=AssertionError("external operation forbidden")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.machine = {"id": "lane-1", "host": "none",
                        "collector": {"enabled": True, "ssh": "alpha", "host_id": "alpha"}}
        self.config = {"machines": [self.machine], "title": "Synthetic dashboard"}
        (self.temp / "dashboard.json").write_text(json.dumps(self.config, allow_nan=False))
        self.sentinel = {"ok": False, "procs": [{"tool": "codex", "label": "fallback"}]}

    def test_explicit_no_hub_preserves_config_and_probe_results(self):
        # Losing the optional hub=None API would break existing standalone callers.
        with mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            data, metrics = snapshot.collect(self.temp, hub=None)
        self.assertEqual(data, self.config)
        self.assertEqual(metrics["lane-1"], self.sentinel)
        self.assertIn("taken", metrics)
        probe.assert_called_once_with("none", self.temp)

    def test_no_hub_default_keeps_old_probe_path(self):
        with mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            data, metrics = snapshot.collect(self.temp)
        self.assertEqual(data, self.config)
        self.assertEqual(metrics["lane-1"], self.sentinel)
        probe.assert_called_once_with("none", self.temp)

    def sample(self):
        return {"ok": True, "cores": 4, "load": ["0.1", "0.2", "0.3"],
                "mem_total": 8192, "mem_used": 2048, "mem_used_pct": 25.0,
                "mem_note": "", "procs": [{"tool": "codex", "label": "lane-1", "pids": [7]}],
                "sys": {"cpu_pct": 12.0}}

    def hub_view(self, sample):
        return {"last_id": 1, "store_id": "a" * 16, "hosts": {
            "alpha": {"last_seq": 1, "stale": False, "stale_since": None,
                      "offset_s": 0.0, "sample_fresh": True, "latest_sample": sample}}}

    def test_fresh_sample_is_normalized_and_deeply_detached_without_probing(self):
        sample = self.sample()
        original = copy.deepcopy(sample)
        view = self.hub_view(sample)
        hub = mock.Mock(return_value=({"alpha"}, view))
        with mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            data, metrics = snapshot.collect(self.temp, hub=hub)
        self.assertEqual(data, self.config)
        self.assertEqual(metrics["lane-1"], dict(original, load=[0.1, 0.2, 0.3]))
        probe.assert_not_called()
        hub.assert_called_once_with()
        self.assertEqual(sample, original)
        metrics["lane-1"]["procs"][0]["pids"].append(8)
        self.assertEqual(sample, original)

    def test_ineligible_samples_use_exact_probe_fallback(self):
        cases = ("stale pull", "old sample", "missing sample", "not running",
                 "missing host", "disabled", "absent collector")
        for case in cases:
            with self.subTest(case=case):
                machine = copy.deepcopy(self.machine)
                view = self.hub_view(self.sample())
                selected = {"alpha"}
                host = view["hosts"]["alpha"]
                if case == "stale pull":
                    host["stale"] = True
                elif case == "old sample":
                    host["sample_fresh"] = False
                elif case == "missing sample":
                    host["latest_sample"] = None
                elif case == "not running":
                    selected = set()
                elif case == "missing host":
                    view["hosts"] = {}
                elif case == "disabled":
                    machine["collector"]["enabled"] = False
                else:
                    del machine["collector"]
                (self.temp / "dashboard.json").write_text(json.dumps({"machines": [machine]}))
                with mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
                    _, metrics = snapshot.collect(self.temp, hub=lambda: (selected, view))
                self.assertEqual(metrics["lane-1"], self.sentinel)
                probe.assert_called_once_with("none", self.temp)

    def test_malformed_fresh_sample_gets_sane_page_shape(self):
        sample = self.sample()
        del sample["cores"]
        view = self.hub_view(sample)
        with mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            _, metrics = snapshot.collect(self.temp, hub=lambda: ({"alpha"}, view))
        self.assertEqual(metrics["lane-1"], {"ok": False, "procs": None})
        probe.assert_not_called()

    def test_mixed_machines_resolve_default_host_id_and_keep_probe_defaults(self):
        machines = [{"id": "alpha", "host": "none", "collector": {"enabled": True}},
                    {"id": "lane-2"}, {"id": "lane-3", "host": "none"}]
        (self.temp / "dashboard.json").write_text(json.dumps({"machines": machines}))
        view = self.hub_view(self.sample())
        with mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            _, metrics = snapshot.collect(self.temp, hub=lambda: ({"alpha"}, view))
        self.assertEqual(metrics["alpha"]["load"], [0.1, 0.2, 0.3])
        self.assertEqual(metrics["lane-2"], self.sentinel)
        self.assertEqual(metrics["lane-3"], self.sentinel)
        self.assertEqual(set(metrics), {"alpha", "lane-2", "lane-3", "taken"})
        probe.assert_has_calls([mock.call("local", self.temp), mock.call("none", self.temp)],
                               any_order=True)
        self.assertEqual(probe.call_count, 2)

    def running_hub(self):
        store = hub_store.Store(self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        header = {"v": 1, "host_id": "alpha", "epoch": "a" * 32,
                  "boot_id": "boot-1", "first_seq": 1, "last_seq": 1, "now": 100.0}
        event = {"v": 1, "kind": "host.sample", "host_id": "alpha", "epoch": "a" * 32,
                 "boot_id": "boot-1", "host_seq": 1, "ts": 100.0, "mono": 20.0,
                 "provenance": "observed", "source": {"adapter": "sampler", "version": "1"},
                 "data": self.sample()}
        store.ingest("alpha", header, [json.dumps(event, allow_nan=False)], 0, 100.0)
        store.mark_ok("alpha", 100.0, 100.0, 100.0, 100.0)
        puller = hub_pull.Puller(store, [{"id": "lane-1", "host_id": "alpha", "ssh": "alpha"}],
                                 mock.Mock(side_effect=AssertionError("runner used")), interval=2)
        return store, puller

    def test_refresh_uses_running_hub_selection_and_puller_freshness_interval(self):
        store, puller = self.running_hub()
        for now, running, expected in ((100.0, True, dict(self.sample(), load=[0.1, 0.2, 0.3])),
                                       (107.0, True, self.sentinel),
                                       (100.0, False, self.sentinel)):
            with self.subTest(now=now, running=running):
                puller.machines = ([{"id": "lane-1", "host_id": "alpha", "ssh": "alpha"}]
                                   if running else [])
                with contextlib.ExitStack() as stack:
                    stack.enter_context(mock.patch.dict(live.STATE, {"hub": (store, puller)}))
                    stack.enter_context(mock.patch.object(live.time, "time", return_value=now))
                    stack.enter_context(mock.patch.object(live, "render", return_value="page"))
                    probe = stack.enter_context(mock.patch.object(snapshot, "probe", return_value=self.sentinel))
                    live.refresh(self.temp)
                    payload = json.loads(live.STATE["payload"])
                    self.assertEqual(payload["metrics"]["lane-1"], expected)
                    if running and now == 100.0:
                        probe.assert_not_called()
                    else:
                        probe.assert_called_once_with("none", self.temp)

    def test_live_json_omits_collector_and_preserves_shape_with_or_without_hub(self):
        self.config.update(network={"label": "synthetic"}, source="fixture")
        self.config["machines"].append({"id": "lane-2", "host": "none", "label": "Second"})
        (self.temp / "dashboard.json").write_text(json.dumps(self.config, allow_nan=False))
        for hub in (None, self.running_hub()):
            with self.subTest(has_hub=hub is not None):
                with contextlib.ExitStack() as stack:
                    stack.enter_context(mock.patch.dict(live.STATE, {
                        "hub": hub, "key": "invented-key", "hosts": {"alpha"}}))
                    stack.enter_context(mock.patch.object(live.time, "time", return_value=100.0))
                    stack.enter_context(mock.patch.object(snapshot, "probe", return_value=self.sentinel))
                    render = stack.enter_context(mock.patch.object(live, "render", return_value="page"))
                    live.refresh(self.temp)
                    handler = live.Handler.__new__(live.Handler)
                    handler.path = "/live.json?k=invented-key"
                    handler.headers = {"Host": "alpha"}
                    handler.client_address = ("alpha", 0)
                    handler.rfile = io.BytesIO()
                    handler.wfile = io.BytesIO()
                    handler.send_response = mock.Mock()
                    handler.send_error = mock.Mock()
                    handler.send_header = mock.Mock()
                    handler.end_headers = mock.Mock()
                    handler.do_GET()
                    handler.send_response.assert_called_once_with(200)
                    handler.send_error.assert_not_called()
                    payload = json.loads(handler.wfile.getvalue())
                    self.assertEqual(set(payload), {"updated", "metrics", "machines", "network", "source"})
                    self.assertEqual(payload["updated"], payload["metrics"]["taken"])
                    self.assertEqual(set(payload["metrics"]), {"taken", "lane-1", "lane-2"})
                    self.assertEqual(payload["metrics"]["lane-2"], self.sentinel)
                    self.assertEqual(payload["network"], {"label": "synthetic"})
                    self.assertEqual(payload["source"], "fixture")
                    self.assertEqual(payload["machines"], [
                        {"id": "lane-1", "host": "none"},
                        {"id": "lane-2", "host": "none", "label": "Second"}])
                    self.assertEqual(render.call_args.args[0]["machines"], self.config["machines"])
        self.assertEqual(json.loads((self.temp / "dashboard.json").read_text()), self.config)

    def test_standalone_cli_never_loads_sqlite_or_creates_state(self):
        # A production hub import or startup in the CLI would violate isolation.
        code = (
            "import sys; from pathlib import Path; "
            "sys.path.insert(0, str(Path.cwd() / 'skill' / 'scripts')); "
            "import snapshot; sys.argv = ['snapshot.py', sys.argv[1]]; "
            "assert snapshot.main() == 0; "
            "print('sqlite3' in sys.modules); print('hub_store' in sys.modules)"
        )
        result = subprocess.run([sys.executable, "-I", "-c", code, str(self.temp)],
                                cwd=ROOT, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(result.stdout.splitlines()[-2:], ["False", "False"])
        self.assertFalse((self.temp / ".state").exists())
        metrics = json.loads((self.temp / "metrics.json").read_text())
        self.assertEqual(metrics["lane-1"], {"ok": False})


if __name__ == "__main__":
    unittest.main()
