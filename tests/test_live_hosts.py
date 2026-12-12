"""Invented host discovery and request fixtures; no real external operations."""
import contextlib
import io
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import live
from tests.registry_isolation import isolated_registry


@isolated_registry
class IsolatedLiveTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.run = self.stack.enter_context(mock.patch.object(
            live.subprocess, "run", side_effect=AssertionError("unexpected subprocess")))
        self.socket = self.stack.enter_context(mock.patch.object(
            live.socket, "socket", side_effect=AssertionError("unexpected socket")))


class LanIPTests(IsolatedLiveTests):
    def fallback(self, address="192.0.2.20"):
        self.run.side_effect = FileNotFoundError("invented missing command")
        sock = mock.Mock()
        sock.getsockname.return_value = (address, 40000)
        self.socket.side_effect = None
        self.socket.return_value = sock
        return sock

    def test_linux_fallback_returns_primary_ipv4_and_closes_without_sending(self):
        sock = self.fallback()
        self.assertEqual(live.lan_ip(), "192.0.2.20")
        self.socket.assert_called_once_with(socket.AF_INET, socket.SOCK_DGRAM)
        self.assertEqual(sock.method_calls, [mock.call.connect(("192.0.2.1", 9)),
                                           mock.call.getsockname(), mock.call.close()])
        self.assertEqual(self.run.call_args_list, [
            mock.call(["ipconfig", "getifaddr", "en0"], capture_output=True, text=True, timeout=5),
            mock.call(["ipconfig", "getifaddr", "en1"], capture_output=True, text=True, timeout=5)])

    def test_macos_interfaces_win_without_opening_socket(self):
        for outputs in (("192.0.2.21\n",), ("", "192.0.2.21\n")):
            with self.subTest(outputs=outputs):
                self.run.reset_mock()
                self.run.side_effect = [subprocess.CompletedProcess([], 0, stdout=out)
                                        for out in outputs]
                self.assertEqual(live.lan_ip(), "192.0.2.21")
                self.assertEqual(self.run.call_count, len(outputs))
                self.socket.assert_not_called()

    def test_empty_or_timed_out_macos_discovery_reaches_fallback(self):
        for failure in (subprocess.CompletedProcess([], 0, stdout=""),
                        subprocess.TimeoutExpired("ipconfig", 5)):
            with self.subTest(failure=type(failure).__name__):
                sock = self.fallback()
                self.run.side_effect = [failure, failure]
                self.assertEqual(live.lan_ip(), "192.0.2.20")
                sock.close.assert_called_once_with()


    def test_fallback_rejects_excluded_ranges_and_invalid_ipv4(self):
        for address in ("127.0.0.1", "127.2.3.4", "169.254.1.2", "100.64.0.0",
                        "100.100.1.2", "100.127.255.255", "::1", "not-an-ip"):
            with self.subTest(address=address):
                sock = self.fallback(address)
                self.assertEqual(live.lan_ip(), "")
                sock.close.assert_called_once_with()

    def test_fallback_keeps_addresses_outside_tailnet_range(self):
        for address in ("100.63.255.255", "100.128.0.0"):
            with self.subTest(address=address):
                sock = self.fallback(address)
                self.assertEqual(live.lan_ip(), address)
                sock.close.assert_called_once_with()

    def test_socket_creation_error_returns_empty(self):
        self.fallback()
        self.socket.side_effect = OSError("invented socket error")
        self.assertEqual(live.lan_ip(), "")

    def test_socket_operation_errors_return_empty_and_close(self):
        for operation in ("connect", "getsockname", "close"):
            with self.subTest(operation=operation):
                sock = self.fallback()
                getattr(sock, operation).side_effect = OSError("invented socket error")
                self.assertEqual(live.lan_ip(), "")
                sock.close.assert_called_once_with()


class TailnetNameTests(IsolatedLiveTests):
    def name(self):
        self.assertTrue(hasattr(live, "tailnet_name"), "S1 requires the Tailscale DNS-name helper")
        return live.tailnet_name()

    def result(self, value, returncode=0):
        return subprocess.CompletedProcess([], returncode, stdout=json.dumps(value))

    def test_valid_name_strips_trailing_dot_and_uses_existing_cli_contract(self):
        for name in ("alpha.lab.ts.net.", "alpha.lab.ts.net", "lane-1.lab.ts.net."):
            with self.subTest(name=name):
                self.run.reset_mock()
                self.run.side_effect = None
                self.run.return_value = self.result({"Self": {"DNSName": name}})
                self.assertEqual(self.name(), name.rstrip("."))
                self.run.assert_called_once_with(
                    ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "status", "--json"],
                    capture_output=True, text=True, timeout=5)
                self.socket.assert_not_called()

    def test_second_cli_is_tried_when_first_is_unavailable_or_unsuccessful(self):
        for first in (FileNotFoundError("invented missing command"),
                      subprocess.TimeoutExpired("tailscale", 5),
                      self.result({}, returncode=1),
                      subprocess.CompletedProcess([], 0, stdout="bad-json")):
            with self.subTest(first=type(first).__name__):
                self.run.reset_mock()
                self.run.side_effect = [first, self.result({"Self": {"DNSName": "alpha.lab.ts.net."}})]
                self.assertEqual(self.name(), "alpha.lab.ts.net")
                self.assertEqual(self.run.call_args_list, [
                    mock.call(["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "status", "--json"],
                              capture_output=True, text=True, timeout=5),
                    mock.call(["tailscale", "status", "--json"],
                              capture_output=True, text=True, timeout=5)])

    def test_bad_json_or_missing_or_wrong_shape_fields_return_empty(self):
        for value in ({}, {"Self": {}}, {"Self": None}, {"Self": []}, [], None,
                      {"Self": {"DNSName": None}}, {"Self": {"DNSName": 42}}):
            with self.subTest(value=value):
                self.run.side_effect = None
                self.run.return_value = self.result(value)
                self.assertEqual(self.name(), "")
        self.run.return_value = subprocess.CompletedProcess([], 0, stdout="bad-json")
        self.assertEqual(self.name(), "")

    def test_non_tailnet_names_or_disallowed_characters_return_empty(self):
        for name in ("", "ts.net", "alpha.example.net", "alpha.ts.net.evil", "alpha.ts.net:443",
                     "https://alpha.ts.net", "alpha_lab.ts.net", "ALPHA.lab.ts.net",
                     "alpha.lab.ts.net\n", "alpha lab.ts.net", "\u03b1.lab.ts.net"):
            with self.subTest(name=name):
                self.run.side_effect = None
                self.run.return_value = self.result({"Self": {"DNSName": name}})
                self.assertEqual(self.name(), "")

    def test_nonzero_exit_ignores_even_valid_stdout(self):
        self.run.side_effect = None
        self.run.return_value = self.result({"Self": {"DNSName": "alpha.lab.ts.net."}}, returncode=1)
        self.assertEqual(self.name(), "")
        self.assertEqual(self.run.call_count, 2)

    def test_timeout_and_os_error_return_empty(self):
        for error in (subprocess.TimeoutExpired("tailscale", 5), OSError("invented command error")):
            with self.subTest(error=type(error).__name__):
                self.run.reset_mock()
                self.run.side_effect = error
                self.assertEqual(self.name(), "")
                self.assertEqual(self.run.call_count, 2)


class StartupHostTests(IsolatedLiveTests):
    def startup(self, lan=True, ip="192.0.2.20", tailnet="100.100.1.2", name="alpha.lab.ts.net"):
        with contextlib.ExitStack() as stack:
            folder = stack.enter_context(tempfile.TemporaryDirectory())
            stack.enter_context(mock.patch.dict(live.STATE, {
                "hosts": set(), "key": None, "phone": None, "payload": b"{}",
                "page": b"page", "hub": None, "chat": None}, clear=True))
            stack.enter_context(mock.patch.object(live, "EVERY", [15.0]))
            argv = ["live.py", folder] + (["--lan"] if lan else [])
            stack.enter_context(mock.patch.object(sys, "argv", argv))
            helpers = {}
            for helper, value in (("lan_ip", ip), ("tailnet_ip", tailnet), ("tailnet_name", name),
                                  ("access_key", "invented-key")):
                helpers[helper] = stack.enter_context(mock.patch.object(live, helper, return_value=value))
            for helper in ("initialize_hub", "refresh"):
                stack.enter_context(mock.patch.object(live, helper))
            thread = stack.enter_context(mock.patch.object(live.threading, "Thread"))
            server = stack.enter_context(mock.patch.object(live, "QuietServer"))
            stack.enter_context(mock.patch.object(live.accounts_feed, "Feed"))
            stack.enter_context(mock.patch.object(live, "ACCOUNTS"))
            stack.enter_context(mock.patch("builtins.print"))
            self.assertEqual(live.main(), 0)
            server.assert_called_once_with(("0.0.0.0" if lan else "127.0.0.1", 8790), live.Handler)
            server.return_value.serve_forever.assert_called_once_with()
            thread.return_value.start.assert_called_once_with()
            if not lan:
                for helper in helpers.values():
                    helper.assert_not_called()
            return dict(live.STATE)

    def loopbacks(self):
        return {"127.0.0.1:8790", "localhost:8790", "[::1]:8790"}

    def test_lan_startup_adds_exact_ip_and_https_name_entries(self):
        state = self.startup()
        self.assertEqual(state["hosts"], self.loopbacks() | {
            "192.0.2.20:8790", "100.100.1.2:8790", "alpha.lab.ts.net", "alpha.lab.ts.net:443"})
        self.assertEqual(state["key"], "invented-key")
        self.assertEqual(state["phone"], "http://100.100.1.2:8790/?k=invented-key")

    def test_without_lan_only_loopbacks_are_allowed_and_discovery_is_skipped(self):
        state = self.startup(lan=False)
        self.assertEqual(state["hosts"], self.loopbacks())
        self.assertIsNone(state["key"])
        self.assertIsNone(state["phone"])

    def test_dns_name_without_ip_adds_hosts_without_changing_phone(self):
        state = self.startup(ip="", tailnet="")
        self.assertEqual(state["hosts"], self.loopbacks() | {"alpha.lab.ts.net", "alpha.lab.ts.net:443"})
        self.assertIsNone(state["phone"])

    def test_missing_addresses_preserve_phone_link_precedence(self):
        for ip, tailnet, phone in (("192.0.2.20", "100.100.1.2", "100.100.1.2"),
                                   ("192.0.2.20", "", "192.0.2.20"),
                                   ("", "100.100.1.2", "100.100.1.2"), ("", "", "")):
            with self.subTest(ip=ip, tailnet=tailnet):
                state = self.startup(ip=ip, tailnet=tailnet, name="")
                expected = self.loopbacks() | {address + ":8790" for address in (ip, tailnet) if address}
                self.assertEqual(state["hosts"], expected)
                self.assertEqual(state["phone"], "http://" + phone + ":8790/?k=invented-key" if phone else None)

    def handler(self, state, host, key):
        handler = live.Handler.__new__(live.Handler)
        handler.path = "/live.json" + ("?k=" + key if key is not None else "")
        handler.headers = {"Host": host}
        handler.client_address = ("192.0.2.30", 40000)
        handler.rfile = io.BytesIO()
        handler.wfile = io.BytesIO()
        for method in ("send_response", "send_error", "send_header", "end_headers"):
            setattr(handler, method, mock.Mock())
        with mock.patch.dict(live.STATE, state, clear=True):
            handler.do_GET()
        return handler

    def test_real_handler_accepts_only_discovered_name_with_correct_key(self):
        state = self.startup()
        for host in ("alpha.lab.ts.net", "alpha.lab.ts.net:443", "ALPHA.LAB.TS.NET"):
            with self.subTest(host=host):
                handler = self.handler(state, host, "invented-key")
                handler.send_response.assert_called_once_with(200)
                handler.send_error.assert_not_called()
                self.assertEqual(handler.wfile.getvalue(), b"{}")

    def test_real_handler_rejects_other_hosts_and_missing_or_wrong_key(self):
        state = self.startup()
        for host, key in (("beta.lab.ts.net", "invented-key"),
                          ("alpha.lab.ts.net.evil", "invented-key"),
                          ("alpha.lab.ts.net:8790", "invented-key"),
                          ("alpha.lab.ts.net", None), ("alpha.lab.ts.net", "wrong-key"),
                          ("alpha.lab.ts.net:443", None), ("alpha.lab.ts.net:443", "wrong-key")):
            with self.subTest(host=host, key=key):
                handler = self.handler(state, host, key)
                handler.send_error.assert_called_once_with(404)
                handler.send_response.assert_not_called()
                self.assertEqual(handler.wfile.getvalue(), b"")
