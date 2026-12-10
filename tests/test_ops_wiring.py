"""LP2 integration: real GET dispatch, invented state, no sockets or commands."""
import contextlib
import importlib.util
import io
from pathlib import Path
import re
import sys
import tempfile
from types import SimpleNamespace
import unittest
from tests.registry_isolation import isolated_registry
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import accounts_feed
import live
import ops_routes


PAGES = ("/ops", "/view/machines", "/view/pipeline", "/view/graph",
         "/view/terminal", "/view/accounts", "/view/runlog")
BASE_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff"}


@isolated_registry
class OpsWiringTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        for target in ("subprocess.run", "subprocess.Popen", "snapshot.probe",
                       "threading.Thread.start"):
            self.stack.enter_context(mock.patch(target, side_effect=AssertionError("external operation")))
        self.stack.enter_context(mock.patch.dict(live.STATE, {
            "hosts": {"alpha"}, "key": "invented-key", "page": b"classic page",
            "payload": b'{"machines":[]}', "chat": None, "phone": None, "hub": None,
        }))

    def request(self, path, key="invented-key", host="alpha", client="alpha", writer=None):
        handler = live.Handler.__new__(live.Handler)
        handler.path = path
        if key is not None:
            handler.path += ("&" if "?" in path else "?") + "k=" + key
        handler.headers = {"Host": host}
        handler.client_address = (client, 0)
        handler.rfile = io.BytesIO()
        handler.wfile = writer if writer is not None else io.BytesIO()
        handler.send_response = mock.Mock()
        handler.send_error = mock.Mock()
        handler.send_header = mock.Mock()
        handler.end_headers = mock.Mock()
        handler.do_GET()
        return handler

    def assert_ok(self, handler, kind, body=None):
        handler.send_error.assert_not_called()
        handler.send_response.assert_called_once_with(200)
        handler.end_headers.assert_called_once_with()
        headers = dict(call.args for call in handler.send_header.call_args_list)
        self.assertEqual(len(headers), handler.send_header.call_count, "duplicate header")
        self.assertEqual(headers["Content-Type"], kind)
        self.assertEqual(headers["Content-Length"], str(len(handler.wfile.getvalue())))
        for name, value in BASE_HEADERS.items():
            self.assertEqual(headers[name], value)
        if body is not None:
            self.assertEqual(handler.wfile.getvalue(), body)
        return headers

    def assert_error(self, handler, status=404):
        handler.send_error.assert_called_once_with(status)
        handler.send_response.assert_not_called()
        handler.send_header.assert_not_called()
        handler.end_headers.assert_not_called()
        self.assertEqual(handler.wfile.getvalue(), b"")

    def asset_paths(self):
        assets = ROOT / "skill" / "assets" / "ops"
        return (["/ops/assets/" + p.name for p in sorted(assets.glob("*.css"))] +
                ["/ops/assets/js/" + p.name for p in sorted((assets / "js").glob("*.js"))] +
                ["/ops/assets/js/status.js"])

    def test_pages_reach_real_responder_with_matching_view_and_nonce(self):
        # Missing dispatch, a lost header, or reused response must fail here.
        for path in PAGES:
            with self.subTest(path=path):
                nonces = []
                for _ in range(2):
                    handler = self.request(path)
                    headers = self.assert_ok(handler, "text/html; charset=utf-8")
                    body = handler.wfile.getvalue()
                    view = "ops" if path == "/ops" else path.rsplit("/", 1)[1]
                    self.assertIn(('data-view="%s"' % view).encode(), body)
                    nonce = re.findall(rb'nonce="([A-Za-z0-9_-]{22})"', body)
                    self.assertEqual(len(nonce), 1)
                    nonces.append(nonce[0])
                    self.assertEqual(headers["Content-Security-Policy"],
                                     "default-src 'self'; script-src 'nonce-%s' 'strict-dynamic'; "
                                     "style-src 'self'; img-src 'self' data:; connect-src 'self'; "
                                     "base-uri 'none'; form-action 'none'; frame-ancestors 'none'" %
                                     nonce[0].decode("ascii"))
                self.assertNotEqual(*nonces)

    def test_every_asset_and_generated_status_reaches_real_responder(self):
        for path in self.asset_paths():
            with self.subTest(path=path):
                kind = "text/css; charset=utf-8" if path.endswith(".css") else "text/javascript; charset=utf-8"
                handler = self.request(path)
                headers = self.assert_ok(handler, kind)
                self.assertEqual(headers["Content-Security-Policy"],
                                 "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
                if path.endswith("/status.js"):
                    self.assertTrue(handler.wfile.getvalue().startswith(b"const LIVE = true;\n"))
                    self.assertIn(b"export { liveStatus, liveBasis, badgeParts, actLabel };", handler.wfile.getvalue())
                else:
                    self.assertEqual(handler.wfile.getvalue(),
                                     (ROOT / "skill" / "assets" / "ops" / path[len("/ops/assets/"):]).read_bytes())

    def test_all_new_routes_keep_host_and_key_gates(self):
        for path in list(PAGES) + self.asset_paths() + ["/accounts.json", "/accounts.json?refresh=1"]:
            for options in ({"key": None}, {"key": "wrong-key"}, {"host": "beta"}, {"host": ""}):
                with self.subTest(path=path, options=options):
                    self.assert_error(self.request(path, **options))

    def test_unknown_views_and_escaping_or_unknown_assets_stay_not_found(self):
        for path in ("/view/x", "/view/accounts/", "/ops/", "/rollups",
                     "/ops/assets/../template.html", "/ops/assets/js/../../template.html",
                     "/ops/assets/%2e%2e/template.html", "/ops/assets/js/%2E%2E/main.js",
                     "/ops/assets//skill/assets/template.html", "/skill/assets/template.html",
                     "/ops/assets//outside/theme.css",
                     "/ops/assets/..\\template.html", "/ops/assets/missing.css",
                     "/ops/assets/js/missing.js", "/ops/assets/index.html"):
            with self.subTest(path=path):
                self.assert_error(self.request(path))

    def test_asset_symlink_outside_ops_tree_stays_not_found(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            assets = root / "ops"
            assets.mkdir()
            outside = root / "outside.css"
            outside.write_text("invented outside content", encoding="utf-8")
            (assets / "escape.css").symlink_to(outside)
            with mock.patch.object(ops_routes, "ASSETS", assets):
                self.assert_error(self.request("/ops/assets/escape.css"))

    def test_accounts_disabled_body_and_refresh_run_no_command_or_thread(self):
        for path in ("/accounts.json", "/accounts.json?refresh=1"):
            with self.subTest(path=path):
                self.assert_ok(self.request(path), "application/json",
                               b'{"enabled": false, "providers": []}')

    def test_fresh_live_module_constructs_disabled_feed_without_external_work(self):
        spec = importlib.util.spec_from_file_location("live_lp2_test", ROOT / "skill" / "scripts" / "live.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertTrue(hasattr(module, "ACCOUNTS"), "LP2 needs the disabled feed instance")
        self.assertIsInstance(module.ACCOUNTS, accounts_feed.Feed)
        self.assertFalse(module.ACCOUNTS.enabled)
        self.assertEqual(module.ACCOUNTS.body(), {"enabled": False, "providers": []})

    def test_existing_classic_and_json_routes_keep_exact_responses(self):
        live.STATE.update(chat={"title": "Invented chat", "transcript": "invented"}, phone="invented-link")
        with mock.patch.object(live, "read_feed", return_value=[]) as read:
            for path, kind, body, options in (
                ("/", "text/html; charset=utf-8", b"classic page", {}),
                ("/index.html", "text/html; charset=utf-8", b"classic page", {}),
                ("/live.json", "application/json", b'{"machines":[]}', {}),
                ("/chat.json", "application/json", b'{"title": "Invented chat", "items": []}', {}),
                ("/phone.json", "application/json", b'{"url": "invented-link"}', {"client": "127.0.0.1"}),
                ("/phone.json", "application/json", b'{"url": "invented-link"}', {"client": "::1"}),
            ):
                with self.subTest(path=path, options=options):
                    headers = self.assert_ok(self.request(path, **options), kind, body)
                    if kind == "text/html; charset=utf-8":
                        self.assertIn("default-src 'self'", headers.pop("Content-Security-Policy"))
                    self.assertEqual(headers, dict(BASE_HEADERS, **{
                        "Content-Type": kind, "Content-Length": str(len(body))}))
            read.assert_called_once_with("invented")

    def test_existing_absent_and_restricted_routes_stay_not_found(self):
        for path in ("/chat.json", "/phone.json", "/events", "/history", "/snapshot", "/unknown"):
            with self.subTest(path=path):
                self.assert_error(self.request(path))
        live.STATE["phone"] = "invented-link"
        self.assert_error(self.request("/phone.json"))
        for path in ("/", "/index.html", "/live.json", "/chat.json", "/phone.json",
                     "/events", "/history", "/snapshot"):
            for options in ({"key": None}, {"host": "beta"}):
                with self.subTest(path=path, options=options):
                    self.assert_error(self.request(path, **options))

    def test_existing_local_mode_without_key_still_serves_classic_page(self):
        live.STATE["key"] = None
        self.assert_ok(self.request("/", key=None), "text/html; charset=utf-8", b"classic page")

    def test_existing_hub_routes_keep_responses_and_validation(self):
        event = {"id": 1, "kind": "heartbeat"}
        store = SimpleNamespace(
            events_since=lambda since, limit: [event] if since == 0 else [],
            stream_events_since=lambda since, limit: [event] if since == 0 else [],
            snapshot=lambda now, interval: {"hosts": {"alpha": {"stale": False}}, "last_id": 1},
            id_range=lambda: (1, 1),
        )
        puller = SimpleNamespace(interval=3, machines=[{"host_id": "alpha", "id": "lane-1"}])
        live.STATE["hub"] = store, puller
        for path, body in (("/history?since=0&limit=1", b'{"events":[{"id":1,"kind":"heartbeat"}],"next":1}'),
                           ("/history?since=1", b'{"events":[],"next":1}'),
                           ("/snapshot", b'{"hosts":{"alpha":{"stale":false,"machine_id":"lane-1"}},"last_id":1}')):
            with self.subTest(path=path):
                headers = self.assert_ok(self.request(path), "application/json", body)
                self.assertEqual(headers, dict(BASE_HEADERS, **{
                    "Content-Type": "application/json", "Content-Length": str(len(body))}))
        for path in ("/events?since=bad", "/history?limit=bad", "/snapshot?since=bad"):
            self.assert_error(self.request(path), 400)

        class Disconnected(io.BytesIO):
            def write(self, data):
                super().write(data)
                if data.startswith(b"id:"):
                    raise BrokenPipeError("invented disconnect")

        writer = Disconnected()
        handler = self.request("/events?since=0", writer=writer)
        handler.send_response.assert_called_once_with(200)
        handler.send_error.assert_not_called()
        handler.end_headers.assert_called_once_with()
        self.assertEqual(dict(call.args for call in handler.send_header.call_args_list),
                         dict(BASE_HEADERS, **{"Content-Type": "text/event-stream"}))
        self.assertEqual(writer.getvalue(),
                         b'retry: 3000\n\nid: 1\nevent: heartbeat\ndata: {"id":1,"kind":"heartbeat"}\n\n')


if __name__ == "__main__":
    unittest.main()
