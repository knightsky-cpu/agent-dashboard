"""Hub startup and HTTP tests with invented data and no sockets or probes."""
import contextlib
import builtins
import importlib.util
import io
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock
from urllib.parse import quote


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import snapshot
import hub_pull
import hub_store
import live
from tests.registry_isolation import isolated_registry


@isolated_registry
class HubRouteTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        for target in ("snapshot.probe", "snapshot.subprocess.run",
                       "subprocess.Popen", "subprocess.run"):
            self.stack.enter_context(mock.patch(target, side_effect=AssertionError("external operation")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(mock.patch.dict(live.STATE, {
            "hub": None, "key": "invented-key", "hosts": {"alpha"},
            "page": b"page", "payload": b"{}", "chat": None, "phone": None}))

    def config(self, machines):
        (self.temp / "dashboard.json").write_text(json.dumps({"machines": machines}, allow_nan=False))

    def machine(self):
        return {"id": "lane-1", "collector": {"enabled": True, "ssh": "alpha", "host_id": "alpha"}}

    def store(self):
        store = hub_store.Store(self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        return store

    def hub(self):
        store = self.store()
        puller = hub_pull.Puller(store, [{"id": "lane-1", "host_id": "alpha", "ssh": "alpha"}],
                                 mock.Mock(side_effect=AssertionError("runner used")))
        live.STATE["hub"] = store, puller
        return store

    def ingest(self, store, count=1, kind="heartbeat", data=None):
        header = {"v": 1, "host_id": "alpha", "epoch": "a" * 32, "boot_id": "boot-1",
                  "first_seq": 1, "last_seq": count, "now": 100.0}
        events = [{"v": 1, "host_id": "alpha", "epoch": "a" * 32, "boot_id": "boot-1",
                   "host_seq": seq, "ts": 100.0, "mono": 20.0, "kind": kind,
                   "provenance": "observed", "source": {"adapter": "collector", "version": "1"},
                   "data": {} if data is None else data} for seq in range(1, count + 1)]
        store.ingest("alpha", header, (json.dumps(event, allow_nan=False) for event in events), 0, 100.0)

    def handler(self, path, key=True, headers=None, host="alpha", writer=None, module=live):
        handler = module.Handler.__new__(module.Handler)
        handler.path = path + (("&" if "?" in path else "?") + "k=invented-key" if key else "")
        handler.headers = dict({"Host": host}, **(headers or {}))
        handler.client_address = ("alpha", 0)
        handler.rfile = io.BytesIO()
        handler.wfile = io.BytesIO() if writer is None else writer
        handler.send_response = mock.Mock()
        handler.send_error = mock.Mock()
        handler.send_header = mock.Mock()
        handler.end_headers = mock.Mock()
        return handler

    def assert_status(self, handler, status):
        if status == 200:
            handler.send_response.assert_called_once_with(200)
            handler.send_error.assert_not_called()
        else:
            handler.send_error.assert_called_once_with(status)

    def test_start_hub_selects_config_starts_injected_thread_without_pulling(self):
        self.assertTrue(hasattr(live, "start_hub"), "H3 needs startup")
        self.config([self.machine()])
        factory = mock.Mock()
        runner = mock.Mock(side_effect=AssertionError("runner used"))
        store, puller = live.start_hub(self.temp, runner, factory)
        self.addCleanup(store.db.close)
        self.assertTrue((self.temp / ".state" / "hub.sqlite").is_file())
        self.assertEqual(puller.machines, [{"id": "lane-1", "host_id": "alpha", "ssh": "alpha"}])
        self.assertIs(puller.runner, runner)
        factory.assert_called_once()
        self.assertEqual(factory.call_args.kwargs["target"], puller.run)
        self.assertIsInstance(factory.call_args.kwargs["args"][0], threading.Event)
        self.assertTrue(factory.call_args.kwargs["daemon"])
        factory.return_value.start.assert_called_once_with()
        runner.assert_not_called()

    def test_start_hub_without_selected_machines_creates_no_state(self):
        self.assertTrue(hasattr(live, "start_hub"), "H3 needs startup")
        self.config([{"id": "alpha"}])
        factory = mock.Mock()
        self.assertIsNone(live.start_hub(self.temp, mock.Mock(), factory))
        self.assertFalse((self.temp / ".state").exists())
        factory.assert_not_called()

    def test_startup_wrapper_keeps_failure_private_and_disables_hub(self):
        self.assertTrue(hasattr(live, "initialize_hub"), "H3 needs a testable startup wrapper")
        self.config([self.machine()])
        live.STATE["hub"] = object()
        with mock.patch.object(hub_store, "Store", side_effect=ValueError("private detail")):
            with mock.patch("builtins.print") as output:
                live.initialize_hub(self.temp)
        self.assertIsNone(live.STATE["hub"])
        self.assertEqual(output.call_args.args, ("hub failed:", "ValueError"))

    def test_hub_import_failure_keeps_dashboard_available(self):
        self.config([self.machine()])
        real_import = builtins.__import__
        for missing in ("hub_store", "hub_pull", "sqlite3"):
            with self.subTest(missing=missing):
                def guarded_import(name, *args, **kwargs):
                    if name == missing:
                        raise ImportError("private detail")
                    return real_import(name, *args, **kwargs)

                with mock.patch.dict(sys.modules):
                    sys.modules.pop("hub_store", None)
                    sys.modules.pop("hub_pull", None)
                    spec = importlib.util.spec_from_file_location("live_import_test",
                                                                  ROOT / "skill" / "scripts" / "live.py")
                    module = importlib.util.module_from_spec(spec)
                    with mock.patch("builtins.__import__", side_effect=guarded_import):
                        spec.loader.exec_module(module)
                        module.STATE["hub"] = object()
                        with mock.patch("builtins.print") as output:
                            module.initialize_hub(self.temp)
                    self.assertIsNone(module.STATE["hub"])
                    output.assert_called_once_with("hub failed:", "ImportError", flush=True)
                    # The old collection path is retained; never run real probes.
                    with mock.patch.object(module, "collect",
                                           return_value=({"machines": []}, {"taken": 100.0})) as collect:
                        with mock.patch.object(module, "render", return_value="page"):
                            module.refresh(self.temp)
                    collect.assert_called_once_with(self.temp, hub=None)
                    module.STATE.update(key="invented-key", hosts={"alpha"})
                    for path in ("/live.json", "/events", "/history", "/snapshot"):
                        handler = self.handler(path, module=module)
                        handler.do_GET()
                        self.assert_status(handler, 200 if path == "/live.json" else 404)

    def test_new_routes_obey_existing_host_and_key_checks(self):
        self.hub()
        for path in ("/events", "/history", "/snapshot"):
            for kwargs in ({"key": False}, {"host": "beta"}):
                with self.subTest(path=path, kwargs=kwargs):
                    handler = self.handler(path, **kwargs)
                    handler.do_GET()
                    self.assert_status(handler, 404)

    def test_new_routes_without_hub_are_not_found(self):
        for path in ("/events", "/history", "/snapshot"):
            handler = self.handler(path)
            handler.do_GET()
            self.assert_status(handler, 404)

    def test_history_paginates_and_empty_next_keeps_since(self):
        store = self.hub()
        self.ingest(store, 3)
        for query, ids, next_id in (("since=0&limit=2", [1, 2], 2),
                                    ("since=2&limit=2", [3], 3), ("since=9&limit=2", [], 9),
                                    ("since=-3&limit=0", [1], 1), ("since=0&limit=2000", [1, 2, 3], 3)):
            with self.subTest(query=query):
                handler = self.handler("/history?" + query)
                handler.do_GET()
                self.assert_status(handler, 200)
                result = json.loads(handler.wfile.getvalue())
                self.assertEqual([event["id"] for event in result["events"]], ids)
                self.assertEqual(result["next"], next_id)
                if ids:
                    self.assertEqual(result["events"][0]["kind"], "heartbeat")
                    self.assertEqual(result["events"][0]["ts_ingest"], 100.0)
                self.assertIn(mock.call("Content-Type", "application/json"), handler.send_header.call_args_list)

    def test_new_routes_reject_noninteger_parameters(self):
        self.hub()
        for path in ("/events", "/history", "/snapshot"):
            for parameter in ("since", "limit"):
                for value in ("bad", "", "1.5"):
                    with self.subTest(path=path, parameter=parameter, value=value):
                        handler = self.handler(path + "?" + parameter + "=" + value)
                        handler.do_GET()
                        self.assert_status(handler, 400)
            handler = self.handler(path, headers={"Last-Event-ID": "bad"})
            handler.do_GET()
            self.assert_status(handler, 400)

    def test_new_routes_require_bounded_ascii_integer_spelling(self):
        self.hub()
        with mock.patch.object(live, "sse_stream", return_value=None):
            for path in ("/events", "/history", "/snapshot"):
                for parameter in ("since", "limit", "Last-Event-ID"):
                    for value in (" 1 ", "1_0", "+5", "\u0661", "1" * 20, "1\n", "-"):
                        with self.subTest(path=path, parameter=parameter, value=value):
                            if parameter == "Last-Event-ID":
                                handler = self.handler(path, headers={parameter: value})
                            else:
                                handler = self.handler(path + "?" + parameter + "=" + quote(value, safe=""))
                            handler.do_GET()
                            self.assert_status(handler, 400)

    def test_new_routes_accept_signed_ascii_integer_boundaries(self):
        self.hub()
        with mock.patch.object(live, "sse_stream", return_value=None):
            for path in ("/events", "/history", "/snapshot"):
                for parameter in ("since", "limit", "Last-Event-ID"):
                    for value in ("0", "-1", "9" * 19, "-" + "9" * 19):
                        with self.subTest(path=path, parameter=parameter, value=value):
                            if parameter == "Last-Event-ID":
                                handler = self.handler(path, headers={parameter: value})
                            else:
                                handler = self.handler(path + "?" + parameter + "=" + value)
                            handler.do_GET()
                            self.assert_status(handler, 200)

    def test_snapshot_merges_machine_ids_without_aliases_or_mutating_store(self):
        store = self.hub()
        self.ingest(store, kind="host.sample", data={"ok": True, "cores": 2})
        store.record_error("beta", "timeout", 100.0)
        handler = self.handler("/snapshot")
        handler.do_GET()
        self.assert_status(handler, 200)
        result = json.loads(handler.wfile.getvalue())
        self.assertEqual(result["last_id"], 1)
        self.assertRegex(result["store_id"], r"^[0-9a-f]{16}$")
        self.assertEqual(result["hosts"]["alpha"]["machine_id"], "lane-1")
        self.assertIsNone(result["hosts"]["beta"]["machine_id"])
        self.assertEqual(result["hosts"]["alpha"]["latest_sample"], {"ok": True, "cores": 2})
        self.assertNotIn("machine_id", store.snapshot(100.0, 3)["hosts"]["alpha"])
        self.assertNotIn("ssh", handler.wfile.getvalue().decode())

    def rollup_row(self, store, host="alpha", res=60, bucket=0, busy=1.5, events=2):
        store.db.execute("""INSERT INTO rollups
            (host_id,res,bucket,cpu_pct,mem_pct,load1,n,busy,events)
            VALUES (?, ?, ?, 99, 88, 7, 2, ?, ?)""", (host, res, bucket, busy, events))

    def rollup_request(self, query="since=0&res=60", now=180, **kwargs):
        handler = self.handler("/rollups?" + query, **kwargs)
        with mock.patch.object(live.time, "time", return_value=now):
            handler.do_GET()
        return handler

    def test_rollups_shape_since_closed_buckets_and_privacy(self):
        store = self.hub()
        # The source includes fields that must never be copied into this response.
        self.ingest(store, kind="host.sample", data={"procs": [
            {"tool": "codex", "label": "private-fixture", "act": "busy"}]})
        store.record_error("beta", "timeout", 100)
        store.rollup(120)
        with store.db:
            self.rollup_row(store, bucket=0)
            self.rollup_row(store, bucket=120, busy=0, events=0)
            self.rollup_row(store, bucket=180)
            self.rollup_row(store, bucket=240)
            self.rollup_row(store, host="beta", bucket=60, busy=None, events=3)
            self.rollup_row(store, res=900)
        handler = self.rollup_request("since=60&res=60")
        self.assert_status(handler, 200)
        self.assertEqual(json.loads(handler.wfile.getvalue()), {
            "res": 60, "now": 180, "hosts": {
                "alpha": {"machine": "lane-1", "buckets": [[60, 1, 0], [120, 0, 0]]},
                "beta": {"machine": None, "buckets": [[60, None, 3]]}}})
        for header in (("Content-Type", "application/json"), ("Cache-Control", "no-store"),
                       ("Referrer-Policy", "no-referrer"), ("X-Content-Type-Options", "nosniff"),
                       ("Content-Length", str(len(handler.wfile.getvalue())))):
            self.assertIn(mock.call(*header), handler.send_header.call_args_list)

    def test_rollups_caps_are_per_host_resolution_and_oldest_first(self):
        store = self.hub()
        for host in ("alpha", "beta"):
            store.record_error(host, "timeout", 0)
        with store.db:
            for res in (60, 900):
                for host in ("alpha", "beta"):
                    for index in reversed(range(675)):
                        self.rollup_row(store, host=host, res=res, bucket=index * res, events=index)
        for res, cap in ((60, 360), (900, 672)):
            with self.subTest(res=res):
                handler = self.rollup_request("since=0&res=" + str(res), now=900000)
                self.assert_status(handler, 200)
                result = json.loads(handler.wfile.getvalue())
                self.assertEqual(set(result["hosts"]), {"alpha", "beta"})
                for host in result["hosts"].values():
                    self.assertEqual(len(host["buckets"]), cap)
                    self.assertEqual(host["buckets"], [[i * res, 1.5, i] for i in range(cap)])

    def test_rollups_closed_boundary_applies_to_both_resolutions(self):
        store = self.hub()
        store.record_error("alpha", "timeout", 0)
        with store.db:
            for res in (60, 900):
                self.rollup_row(store, res=res, bucket=res)
                self.rollup_row(store, res=res, bucket=2 * res)
        for res in (60, 900):
            for now, buckets in ((2 * res - .001, []), (2 * res, [[res, 1.5, 2]]),
                                 (2 * res + .5, [[res, 1.5, 2]])):
                with self.subTest(res=res, now=now):
                    handler = self.rollup_request("since=" + str(res) + "&res=" + str(res), now=now)
                    self.assert_status(handler, 200)
                    hosts = json.loads(handler.wfile.getvalue())["hosts"]
                    self.assertEqual(hosts.get("alpha", {}).get("buckets", []), buckets)

    def test_rollups_omit_legacy_rows_and_empty_hosts_without_defaulting(self):
        store = self.hub()
        store.record_error("alpha", "timeout", 0)
        store.record_error("beta", "timeout", 0)
        with store.db:
            for res in (60, 900):
                self.rollup_row(store, res=res, busy=None, events=None)
                self.rollup_row(store, host="beta", res=res, busy=2, events=None)
                self.rollup_row(store, res=res, bucket=res, busy=None, events=4)
        for res in (60, 900):
            handler = self.rollup_request("since=0&res=" + str(res), now=1800)
            self.assert_status(handler, 200)
            self.assertEqual(json.loads(handler.wfile.getvalue())["hosts"], {
                "alpha": {"machine": "lane-1", "buckets": [[res, None, 4]]}})

    def test_rollups_parameter_refusal_has_no_detail(self):
        self.hub()
        bad = ("", "since=0", "res=60", "since=&res=60", "since=0&res=",
               "since=0&res=1", "since=0&res=59", "since=0&res=61", "since=0&res=899",
               "since=0&res=901", "since=0&res=0", "since=0&res=-60",
               "since=0&res=120", "since=0&res=300", "since=0&res=3600",
               "since=-1&res=60", "since=0&since=60&res=60", "since=0&res=60&res=900",
               "since=0&res=60&limit=1", "since=0&res=60&extra", "since=0&res=60&=x",
               "since=0&res=60&k=invented-key", "since=0&res=60&" + "x=1&" * 100)
        bad += tuple("since=" + quote(value, safe="") + "&res=60"
                     for value in ("bad", "1.5", "nan", "inf", "+1", " 1", "1 ", "1\n",
                                   "1_0", "\u0661", "1" * 20, "0 OR 1=1"))
        bad += tuple("since=0&res=" + quote(value, safe="")
                     for value in ("60.0", "+60", " 60", "60\n", "\u0666\u0660", "1" * 20))
        for query in bad:
            with self.subTest(query=query):
                handler = self.rollup_request(query)
                self.assert_status(handler, 400)
                self.assertEqual(handler.wfile.getvalue(), b"")

    def test_rollups_require_canonical_since_and_resolution_with_key_on_and_off(self):
        self.hub()
        bad = ("since=-0&res=60", "since=00&res=60", "since=01&res=60",
               "since=000180&res=60", "since=0&res=060", "since=0&res=00900")
        for key in ("invented-key", None):
            with mock.patch.dict(live.STATE, {"key": key}):
                for query in bad:
                    with self.subTest(key_enabled=key is not None, query=query):
                        handler = self.rollup_request(query, key=key is not None)
                        self.assert_status(handler, 400)
                        self.assertEqual(handler.wfile.getvalue(), b"")
                for query in ("since=0&res=60", "since=1&res=900", "since=180&res=60"):
                    with self.subTest(key_enabled=key is not None, query=query):
                        self.assert_status(self.rollup_request(query, key=key is not None), 200)

    def test_rollups_refuse_blank_extra_and_duplicate_parameters_with_key_on_and_off(self):
        self.hub()
        bad = ("since=0&res=60&extra=", "since=0&res=60&since=", "since=0&res=60&res=",
               "since=&since=0&res=60", "since=0&res=&res=60")
        for key in ("invented-key", None):
            with mock.patch.dict(live.STATE, {"key": key}):
                for query in bad:
                    with self.subTest(key_enabled=key is not None, query=query):
                        handler = self.rollup_request(query, key=key is not None)
                        self.assert_status(handler, 400)
                        self.assertEqual(handler.wfile.getvalue(), b"")

    def test_rollups_future_since_returns_empty_without_sqlite_overflow(self):
        store = self.hub()
        store.record_error("alpha", "timeout", 0)
        with store.db:
            for res in (60, 900):
                self.rollup_row(store, res=res)
                self.rollup_row(store, res=res, bucket=2 * res)
        for res in (60, 900):
            for since in (2 * res, 2 * res + 1, 2 ** 63, 9999999999999999999):
                with self.subTest(res=res, since=since):
                    queries = []
                    store.db.set_trace_callback(queries.append)
                    try:
                        handler = self.rollup_request("since=" + str(since) + "&res=" + str(res),
                                                      now=2 * res + .5)
                    finally:
                        store.db.set_trace_callback(None)
                    self.assert_status(handler, 200)
                    self.assertEqual(json.loads(handler.wfile.getvalue()),
                                     {"res": res, "now": 2 * res + .5, "hosts": {}})
                    self.assertEqual(queries, [], "future cursors must not issue SQL")

    def test_rollups_validate_queries_with_key_protection_disabled(self):
        self.hub()
        with mock.patch.dict(live.STATE, {"key": None}):
            handler = self.rollup_request(key=False)
            self.assert_status(handler, 200)
            for query in ("since=0&res=60&extra=1", "since=0&res=60&since=1",
                          "since=0&res=60&res=900", "since=0&&res=60", "since=0&res=60&"):
                with self.subTest(query=query):
                    handler = self.rollup_request(query, key=False)
                    self.assert_status(handler, 400)

    def test_rollups_database_work_is_bounded_even_with_long_legacy_history(self):
        store = self.hub()
        store.record_error("alpha", "timeout", 0)
        with store.db:
            for res in (60, 900):
                for index in range(10000):
                    self.rollup_row(store, res=res, bucket=index * res,
                                    busy=None if index < 5000 else 2,
                                    events=None if index < 5000 else 1)
        for res, cap in ((60, 360), (900, 672)):
            with self.subTest(res=res):
                steps = []
                def budget():
                    steps.append(1)
                    return len(steps) > 250
                store.db.set_progress_handler(budget, 100)
                try:
                    handler = self.rollup_request("since=0&res=" + str(res), now=10000000)
                finally:
                    store.db.set_progress_handler(None, 0)
                self.assert_status(handler, 200)
                buckets = json.loads(handler.wfile.getvalue())["hosts"]["alpha"]["buckets"]
                self.assertEqual(len(buckets), cap)
                self.assertEqual(buckets[0], [5000 * res, 2, 1])

    def test_rollups_obey_host_and_key_checks_before_reading(self):
        store = self.hub()
        for query in ("since=0&res=60", "since=bad&res=120", ""):
            for kwargs in ({"key": False}, {"key": False, "headers": {"Host": "beta"}},
                           {"host": "beta"}, {"host": ""}, {"host": "alpha.evil"}):
                with self.subTest(query=query, kwargs=kwargs):
                    with mock.patch.object(store, "activity_rollups", wraps=store.activity_rollups) as read:
                        with mock.patch.object(live, "parse_qs", wraps=live.parse_qs) as parse:
                            handler = self.rollup_request(query, **kwargs)
                    self.assert_status(handler, 404)
                    self.assertEqual(handler.wfile.getvalue(), b"")
                    read.assert_not_called()
                    parse.assert_not_called()
            with self.subTest(query=query, wrong_key=True):
                with mock.patch.object(store, "activity_rollups", wraps=store.activity_rollups) as read:
                    with mock.patch.object(live, "parse_qs", wraps=live.parse_qs) as parse:
                        handler = self.rollup_request(query + "&k=wrong", key=False)
                self.assert_status(handler, 404)
                self.assertEqual(handler.wfile.getvalue(), b"")
                read.assert_not_called()
                parse.assert_not_called()

    def test_rollups_wrong_host_is_rejected_before_key_is_accessed(self):
        self.hub()
        class HostFirstState(dict):
            def __getitem__(self, name):
                if name == "key":
                    raise AssertionError("key accessed before rejecting Host")
                return super().__getitem__(name)
        for query in ("since=0&res=60", "since=bad&res=120"):
            with self.subTest(query=query):
                with mock.patch.object(live, "STATE", HostFirstState(live.STATE)):
                    handler = self.rollup_request(query, host="beta")
                self.assert_status(handler, 404)
                self.assertEqual(handler.wfile.getvalue(), b"")

    def test_rollups_without_hub_are_not_found(self):
        handler = self.rollup_request()
        self.assert_status(handler, 404)

    def test_rollups_are_get_only_through_http_dispatch(self):
        self.hub()
        for method in ("POST", "PUT", "DELETE", "HEAD"):
            with self.subTest(method=method):
                handler = self.handler("/rollups?since=0&res=60")
                handler.rfile = io.BytesIO((method + " " + handler.path +
                    " HTTP/1.1\r\nHost: alpha\r\n\r\n").encode("ascii"))
                handler._header_reader = mock.Mock()
                handler.connection = mock.Mock()
                handler.handle_one_request()
                self.assertEqual(handler.send_error.call_args.args[0], 501)
                handler.send_response.assert_not_called()
                self.assertEqual(handler.wfile.getvalue(), b"")

    def stream(self, store, since, count, poll=1, ping=2):
        self.assertTrue(hasattr(live, "sse_stream"), "H3 needs the pure SSE stream")
        frames, sleeps = [], []
        def sleep(delay):
            sleeps.append(delay)
            self.assertLess(len(sleeps), 20, "SSE failed to produce expected frames")
        live.sse_stream(store, since, frames.append, lambda: len(frames) >= count,
                        sleep, poll=poll, ping=ping)
        return frames, sleeps

    def test_sse_framing_matches_history_with_escaped_newline(self):
        store = self.store()
        self.ingest(store, kind="proc.start", data={"pid": 7, "start": 10.0,
                                                    "tool": "codex", "label": "one\ntwo"})
        frames, _ = self.stream(store, 0, 2)
        self.assertEqual(frames[0], b"retry: 3000\n\n")
        lines = frames[1].decode().splitlines()
        self.assertEqual(lines[:2], ["id: 1", "event: proc.start"])
        self.assertEqual(len(lines), 4)
        self.assertIn('one\\ntwo', lines[2])
        self.assertEqual(json.loads(lines[2][6:]), store.events_since(0, 1)[0])

    def test_sse_empty_store_sends_pings_only_on_interval(self):
        frames, sleeps = self.stream(self.store(), 0, 3)
        self.assertEqual(frames, [b"retry: 3000\n\n", b": ping\n\n", b": ping\n\n"])
        self.assertEqual(sleeps, [1, 1, 1, 1])

    def test_sse_polls_events_added_after_connection(self):
        self.assertTrue(hasattr(live, "sse_stream"), "H3 needs the pure SSE stream")
        store, frames = self.store(), []
        def sleep(delay):
            self.ingest(store)
        live.sse_stream(store, 0, frames.append, lambda: len(frames) >= 2, sleep)
        self.assertIn(b"id: 1\nevent: heartbeat\n", frames[1])

    def test_sse_resets_on_old_pruned_or_future_cursor_with_store_identity(self):
        store = self.store()
        for minimum, maximum, since in ((1, 10001, 0), (5, 9, 3), (1, 3, 4), (0, 0, 1)):
            with self.subTest(minimum=minimum, maximum=maximum, since=since):
                with mock.patch.object(store, "id_range", return_value=(minimum, maximum)):
                    frames, sleeps = self.stream(store, since, 3)
                self.assertEqual(len(frames), 2)
                self.assertEqual(frames[1].decode().splitlines()[:2],
                                 ["id: " + str(maximum), "event: reset"])
                self.assertEqual(json.loads(frames[1].decode().splitlines()[2][6:]),
                                 {"store_id": store.store_id()})
                self.assertEqual(sleeps, [])

    def test_sse_reset_boundaries_remain_streamable(self):
        store = self.store()
        for minimum, maximum, since in ((1, 10000, 0), (5, 9, 4), (0, 0, 0)):
            with self.subTest(minimum=minimum, maximum=maximum, since=since):
                with mock.patch.object(store, "id_range", return_value=(minimum, maximum)):
                    frames, _ = self.stream(store, since, 2)
                self.assertEqual(frames[1], b": ping\n\n")

    def test_events_cursor_precedence_default_and_stream_outside_live_lock(self):
        store = self.hub()
        self.ingest(store, 3)
        for path, headers, expected in (("/events?since=0", {}, 0),
                                        ("/events?since=0", {"Last-Event-ID": "2"}, 2),
                                        ("/events", {}, 3),
                                        ("/events?since=-2", {}, 0)):
            with self.subTest(path=path, headers=headers):
                observed = []
                def stream(actual_store, since, write, stopped, sleep):
                    self.assertFalse(live.LOCK.locked())
                    self.assertIs(actual_store, store)
                    observed.append(since)
                    write(b"retry: 3000\n\n")
                with mock.patch.object(live, "sse_stream", side_effect=stream, create=True):
                    handler = self.handler(path, headers=headers)
                    handler.do_GET()
                self.assert_status(handler, 200)
                self.assertEqual(observed, [expected])
                self.assertEqual(handler.wfile.getvalue(), b"retry: 3000\n\n")
                self.assertIn(mock.call("Content-Type", "text/event-stream"), handler.send_header.call_args_list)
                self.assertNotIn("Content-Length", [call.args[0] for call in handler.send_header.call_args_list])

    def test_events_cap_and_recovery_after_twenty_four_abrupt_disconnects(self):
        # Owner, 2026-12-14: 24 streams, so the six-panel Mac wallpaper on two displays fits beside the phone.
        self.hub()
        handlers, responses, rejections = [], [], []
        def stream(store, since, write, stopped, sleep):
            if len(handlers) < 24:
                handler = self.handler("/events")
                handlers.append(handler)
                handler.do_GET()
                responses.append(handler)
            else:
                rejected = self.handler("/events")
                rejected.do_GET()
                self.assert_status(rejected, 503)
                rejections.append(rejected)
            raise BrokenPipeError("invented disconnect")
        with mock.patch.object(live, "sse_stream", side_effect=stream, create=True):
            first = self.handler("/events")
            handlers.append(first)
            first.do_GET()
        self.assert_status(first, 200)
        self.assertEqual(len(handlers), 24)
        self.assertEqual(len(responses), 23)
        for accepted in handlers:              # all 24 streams were accepted, not just the first
            self.assert_status(accepted, 200)
        self.assertEqual(len(rejections), 1)   # exactly the 25th was turned away
        with mock.patch.object(live, "sse_stream", return_value=None, create=True):
            recovered = self.handler("/events")
            recovered.do_GET()
        self.assert_status(recovered, 200)

    def test_history_limit_is_capped_at_one_thousand(self):
        store = self.hub()
        self.ingest(store, 1002)
        handler = self.handler("/history?since=0&limit=9999")
        handler.do_GET()
        self.assert_status(handler, 200)
        result = json.loads(handler.wfile.getvalue())
        self.assertEqual(len(result["events"]), 1000)
        self.assertEqual(result["next"], 1000)

    def test_history_large_integer_cursor_returns_empty_page(self):
        self.hub()
        handler = self.handler("/history?since=9223372036854775808")
        handler.do_GET()
        self.assert_status(handler, 200)
        self.assertEqual(json.loads(handler.wfile.getvalue()),
                         {"events": [], "next": 9223372036854775808})

    def test_events_real_stream_flushes_frames_and_releases_slot_on_write_failure(self):
        store = self.hub()
        self.ingest(store)
        class Writer:
            def __init__(self):
                self.frames = []
                self.flushes = 0
            def write(self, frame):
                self.frames.append(frame)
                if len(self.frames) == 2:
                    raise BrokenPipeError("invented disconnect")
            def flush(self):
                self.flushes += 1
        writer = Writer()
        handler = self.handler("/events?since=0", writer=writer)
        handler.do_GET()
        self.assert_status(handler, 200)
        self.assertEqual(writer.frames[0], b"retry: 3000\n\n")
        self.assertIn(b"id: 1\nevent: heartbeat\n", writer.frames[1])
        self.assertEqual(writer.flushes, 1)
        self.assertEqual(live.SSE_CLIENTS, 0)

    def test_events_socket_write_timeout_is_quiet_and_releases_slot(self):
        self.hub()
        for method in ("write", "flush"):
            with self.subTest(method=method):
                writer = mock.Mock()
                getattr(writer, method).side_effect = socket.timeout("invented timeout")
                with mock.patch("builtins.print") as output:
                    handler = self.handler("/events", writer=writer)
                    handler.do_GET()
                self.assert_status(handler, 200)
                output.assert_not_called()
                self.assertEqual(live.SSE_CLIENTS, 0)
                with mock.patch.object(live, "sse_stream", return_value=None):
                    recovered = self.handler("/events")
                    recovered.do_GET()
                self.assert_status(recovered, 200)
                self.assertEqual(live.SSE_CLIENTS, 0)

    def test_quiet_server_suppresses_socket_timeout(self):
        server = live.QuietServer.__new__(live.QuietServer)
        with mock.patch("builtins.print") as output:
            try:
                raise socket.timeout("invented timeout")
            except socket.timeout:
                server.handle_error(None, ("alpha", 0))
        output.assert_not_called()


if __name__ == "__main__":
    unittest.main()
