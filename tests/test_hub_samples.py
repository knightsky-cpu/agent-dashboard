"""Sample-backed snapshots with invented data, guarded probes and no sockets."""
import contextlib
import copy
import io
import json
import re
from pathlib import Path
import sqlite3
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
import build
from tests.registry_isolation import isolated_registry


@isolated_registry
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
        with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            data, metrics = snapshot.collect(self.temp, hub=None)
        self.assertEqual(data, self.config)
        self.assertEqual(metrics["lane-1"], self.sentinel)
        self.assertIn("taken", metrics)
        probe.assert_called_once_with("none", self.temp)

    def test_no_hub_default_keeps_old_probe_path(self):
        with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            data, metrics = snapshot.collect(self.temp)
        self.assertEqual(data, self.config)
        self.assertEqual(metrics["lane-1"], self.sentinel)
        probe.assert_called_once_with("none", self.temp)

    def test_malformed_collector_blocks_always_fall_back_to_probe(self):
        blocks = [None, [], ["alpha"], "alpha", 7, True, {},
                  {"enabled": []}, {"enabled": 1}]
        blocks += [dict(self.machine["collector"], host_id=value)
                   for value in ([], {}, 7, None)]
        for block in blocks:
            for has_hub in (False, True):
                with self.subTest(block=block, has_hub=has_hub):
                    machine = dict(self.machine, collector=block)
                    config = {"machines": [machine]}
                    (self.temp / "dashboard.json").write_text(json.dumps(config))
                    hub = (lambda: ({"lane-1": "alpha"}, self.hub_view(self.sample()))) if has_hub else None
                    with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
                        data, metrics = snapshot.collect(self.temp, hub=hub)
                    self.assertEqual(data, config)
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
        hub = mock.Mock(return_value=({"lane-1": "alpha"}, view))
        with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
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
                 "missing host", "disabled", "absent collector", "different host selected")
        for case in cases:
            with self.subTest(case=case):
                machine = copy.deepcopy(self.machine)
                view = self.hub_view(self.sample())
                selected = {"lane-1": "alpha"}
                host = view["hosts"]["alpha"]
                if case == "stale pull":
                    host["stale"] = True
                elif case == "old sample":
                    host["sample_fresh"] = False
                elif case == "missing sample":
                    host["latest_sample"] = None
                elif case == "not running":
                    selected = {}
                elif case == "missing host":
                    view["hosts"] = {}
                elif case == "disabled":
                    machine["collector"]["enabled"] = False
                elif case == "different host selected":
                    selected = {"lane-1": "beta"}
                else:
                    del machine["collector"]
                (self.temp / "dashboard.json").write_text(json.dumps({"machines": [machine]}))
                with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
                    _, metrics = snapshot.collect(self.temp, hub=lambda: (selected, view))
                self.assertEqual(metrics["lane-1"], self.sentinel)
                probe.assert_called_once_with("none", self.temp)

    def test_malformed_fresh_sample_gets_sane_page_shape(self):
        sample = self.sample()
        del sample["cores"]
        view = self.hub_view(sample)
        with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            _, metrics = snapshot.collect(self.temp, hub=lambda: ({"lane-1": "alpha"}, view))
        self.assertEqual(metrics["lane-1"], {"ok": False, "procs": None})
        probe.assert_not_called()

    def test_mixed_machines_resolve_default_host_id_and_keep_probe_defaults(self):
        machines = [{"id": "alpha", "host": "none", "collector": {"enabled": True}},
                    {"id": "lane-2"}, {"id": "lane-3", "host": "none"}]
        (self.temp / "dashboard.json").write_text(json.dumps({"machines": machines}))
        view = self.hub_view(self.sample())
        with mock.patch.object(snapshot, "_PROBE_CACHE", {}), mock.patch.object(snapshot, "probe", return_value=self.sentinel) as probe:
            _, metrics = snapshot.collect(self.temp, hub=lambda: ({"alpha": "alpha"}, view))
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
                    stack.enter_context(mock.patch.object(snapshot, "_PROBE_CACHE", {}))
                    probe = stack.enter_context(mock.patch.object(snapshot, "probe", return_value=self.sentinel))
                    live.refresh(self.temp)
                    payload = json.loads(live.STATE["payload"])
                    self.assertEqual(payload["metrics"]["lane-1"], expected)
                    if running and now == 100.0:
                        probe.assert_not_called()
                    else:
                        probe.assert_called_once_with("none", self.temp)

    def test_five_second_refresh_keeps_default_pull_and_sample_boundaries(self):
        store, _ = self.running_hub()
        puller = hub_pull.Puller(store, [{"id": "lane-1", "host_id": "alpha", "ssh": "alpha"}],
                                mock.Mock(side_effect=AssertionError("runner used")))
        self.assertEqual(puller.interval, 3)
        self.assertEqual(live.EVERY, [5.0])
        # Consecutive samples five seconds apart remain fresh and reach the page.
        for now in (100.0, 105.0):
            if now == 105.0:
                event = {k: v for k, v in store.events_since(0, 1)[0].items()
                         if k not in ("id", "ts_ingest")}
                event.update(host_seq=2, ts=105.0, mono=25.0)
                event["data"]["load"] = [0.4, 0.5, 0.6]
                header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                              first_seq=1, last_seq=2, now=105.0)
                store.ingest("alpha", header, [json.dumps(event)], 0, 105.0)
            store.mark_ok("alpha", now, now, now, now)
            with contextlib.ExitStack() as stack:
                stack.enter_context(mock.patch.dict(live.STATE, {"hub": (store, puller)}))
                stack.enter_context(mock.patch.object(live.time, "time", return_value=now + 5))
                stack.enter_context(mock.patch.object(live, "render", return_value="page"))
                live.refresh(self.temp)
                self.assertEqual(json.loads(live.STATE["payload"])["metrics"]["lane-1"]["load"],
                                 [0.1, 0.2, 0.3] if now == 100.0 else [0.4, 0.5, 0.6])
        at_boundary = store.snapshot(114.0, puller.interval)["hosts"]["alpha"]
        self.assertFalse(at_boundary["stale"])
        self.assertIsNone(at_boundary["stale_since"])
        after = store.snapshot(114.001, puller.interval)["hosts"]["alpha"]
        self.assertTrue(after["stale"])
        self.assertEqual(after["stale_since"], 114.0)
        self.assertTrue(store.snapshot(195.0, puller.interval)["hosts"]["alpha"]["sample_fresh"])
        self.assertFalse(store.snapshot(195.001, puller.interval)["hosts"]["alpha"]["sample_fresh"])

    def test_refresh_duplicate_host_sample_belongs_only_to_selected_machine(self):
        machines = [self.machine, dict(self.machine, id="lane-2")]
        (self.temp / "dashboard.json").write_text(json.dumps({"machines": machines}))
        selected, skipped = hub_pull.select_machines(machines)
        self.assertEqual(skipped, [{"id": "lane-2", "kind": "duplicate host_id"}])
        store, puller = self.running_hub()
        puller.machines = selected
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.dict(live.STATE, {"hub": (store, puller)}))
            stack.enter_context(mock.patch.object(live.time, "time", return_value=100.0))
            stack.enter_context(mock.patch.object(live, "render", return_value="page"))
            probe = stack.enter_context(mock.patch.object(snapshot, "probe", return_value=self.sentinel))
            live.refresh(self.temp)
            metrics = json.loads(live.STATE["payload"])["metrics"]
        self.assertEqual(metrics["lane-1"], dict(self.sample(), load=[0.1, 0.2, 0.3]))
        self.assertEqual(metrics["lane-2"], self.sentinel)
        probe.assert_called_once_with("none", self.temp)

    def test_refresh_store_read_errors_fall_back_privately_then_recover(self):
        for error_type in (sqlite3.Error, OSError):
            for previous_page in (b"", b"previous page"):
                with self.subTest(error=error_type.__name__, previous_page=previous_page):
                    store = mock.Mock()
                    store.snapshot.side_effect = error_type("private detail")
                    puller = mock.Mock(machines=[{"id": "lane-1", "host_id": "alpha"}], interval=2)
                    with contextlib.ExitStack() as stack:
                        stack.enter_context(mock.patch.dict(live.STATE, {
                            "hub": (store, puller), "page": previous_page, "payload": b"{}"}))
                        stack.enter_context(mock.patch.object(live.time, "time", return_value=100.0))
                        stack.enter_context(mock.patch.object(live, "render", return_value="page"))
                        output = stack.enter_context(mock.patch("builtins.print"))
                        stack.enter_context(mock.patch.object(snapshot, "_PROBE_CACHE", {}))
                        probe = stack.enter_context(mock.patch.object(snapshot, "probe", return_value=self.sentinel))
                        live.refresh(self.temp)
                        self.assertEqual(json.loads(live.STATE["payload"])["metrics"]["lane-1"], self.sentinel)
                        self.assertEqual(live.STATE["page"], b"page")
                        store.snapshot.assert_called_once_with(100.0, 2)
                        probe.assert_called_once_with("none", self.temp)
                        output.assert_called_once_with(error_type.__name__, flush=True)
                        store.snapshot.side_effect = None
                        store.snapshot.return_value = self.hub_view(self.sample())
                        output.reset_mock()
                        probe.reset_mock()
                        live.refresh(self.temp)
                        self.assertEqual(json.loads(live.STATE["payload"])["metrics"]["lane-1"],
                                         dict(self.sample(), load=[0.1, 0.2, 0.3]))
                        probe.assert_not_called()
                        output.assert_not_called()

    def test_live_json_omits_collector_and_preserves_shape_with_or_without_hub(self):
        self.machine["collector"]["ssh"] = "collector-only-alias"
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
                    render = stack.enter_context(mock.patch.object(live, "render", wraps=build.render))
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
                    self.assertEqual(payload["network"], {"label": "synthetic", "tailnet": None})
                    self.assertEqual(payload["source"], "fixture")
                    self.assertEqual(payload["machines"], [
                        {"id": "lane-1", "host": "none"},
                        {"id": "lane-2", "host": "none", "label": "Second"}])
                    self.assertEqual(render.call_args.args[0]["machines"], payload["machines"])
                    handler.path = "/?k=invented-key"
                    handler.wfile = io.BytesIO()
                    handler.do_GET()
                    self.assertEqual(handler.send_response.call_args, mock.call(200))
                    self.assertEqual(re.sub(rb' nonce="[A-Za-z0-9_-]+"', b"", handler.wfile.getvalue()),
                                     live.STATE["page"])
                    page = handler.wfile.getvalue().decode()
                    self.assertIn('"machines"', page)
                    self.assertNotIn('"collector"', page)
                    self.assertNotIn("collector-only-alias", page)
        self.assertEqual(json.loads((self.temp / "dashboard.json").read_text()), self.config)

    def test_static_build_omits_collector_blocks_and_aliases(self):
        self.machine["collector"]["ssh"] = "collector-only-alias"
        self.config["machines"].append({"id": "lane-2", "host": "none"})
        self.config["chat"] = {"transcript": "invented-feed"}
        (self.temp / "dashboard.json").write_text(json.dumps(self.config))
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(sys, "argv", ["build.py", str(self.temp)]))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            render = stack.enter_context(mock.patch.object(build, "render", wraps=build.render))
            self.assertEqual(build.main(), 0)
        data = render.call_args.args[0]
        self.assertEqual(data["machines"], [{"id": "lane-1"}, {"id": "lane-2"}])
        self.assertNotIn("chat", data)
        page = (self.temp / "agent-dashboard.html").read_text()
        self.assertNotIn('"collector"', page)
        self.assertNotIn("collector-only-alias", page)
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
        for host_id in ("alpha", [], {}, 7, None):
            with self.subTest(host_id=host_id):
                self.machine["collector"]["host_id"] = host_id
                (self.temp / "dashboard.json").write_text(json.dumps(self.config))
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
