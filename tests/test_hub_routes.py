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

    def test_events_cap_and_recovery_after_eight_abrupt_disconnects(self):
        self.hub()
        handlers, responses = [], []
        def stream(store, since, write, stopped, sleep):
            if len(handlers) < 8:
                handler = self.handler("/events")
                handlers.append(handler)
                handler.do_GET()
                responses.append(handler)
            else:
                rejected = self.handler("/events")
                rejected.do_GET()
                self.assert_status(rejected, 503)
            raise BrokenPipeError("invented disconnect")
        with mock.patch.object(live, "sse_stream", side_effect=stream, create=True):
            first = self.handler("/events")
            handlers.append(first)
            first.do_GET()
        self.assert_status(first, 200)
        self.assertEqual(len(handlers), 8)
        self.assertEqual(len(responses), 7)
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
