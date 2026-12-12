"""Invented peer data only; real children are isolated synthetic Python scripts."""
import ast
import contextlib
import copy
from datetime import datetime
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import live
import snapshot
from tests.registry_isolation import isolated_registry

NOW = 1800009600
LIMIT = 4 * 1024 * 1024
EXPECTED_BINARIES = ("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale")
PHONE = {"id": "phone", "name": "Pocket", "host": "none",
         "presence": {"tailscale": "pocket-device"}}
PEER = {"DNSName": "pocket-device.example.test.", "HostName": "different",
        "Online": True, "LastSeen": "2027-01-15T08:00:00Z", "OS": "ios",
        "TailscaleIPs": ["192.0.2.91"], "PublicKey": "canary-key",
        "UserID": "canary-user"}


@isolated_registry
class PresenceTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch("subprocess.Popen", side_effect=AssertionError("external run")))
        self.stack.enter_context(mock.patch("subprocess.run", side_effect=AssertionError("external run")))
        spec = importlib.util.find_spec("presence")
        self.assertIsNotNone(spec, "PH1 presence reader must exist")
        self.p = __import__("presence")

    def read(self, peers=None, machines=None, raw=None, runner=None):
        if raw is None:
            raw = json.dumps({"Peer": {str(i): p for i, p in enumerate([PEER] if peers is None else peers)},
                              "Self": PEER, "User": {"canary-user": {"LoginName": "canary@example.test"}}}).encode()
        fake = runner or mock.Mock(return_value=raw)
        logs = []
        result = self.p.payload([copy.deepcopy(PHONE)] if machines is None else machines,
                                NOW, runner=fake, log=logs.append)
        return result, fake, logs

    def status(self, **changes):
        result, runner, logs = self.read(peers=[dict(PEER, **changes)])
        status = result[0]["presence"]
        self.assertEqual(set(status), {"state", "last_seen", "os", "checked"})
        self.assertEqual(status["checked"], NOW)
        runner.assert_called_once_with([EXPECTED_BINARIES[0], "status", "--json"], timeout=5, max_bytes=LIMIT)
        self.assertEqual(logs, [])
        return status

    def test_online_offline_and_os_allowlist(self):
        self.assertEqual(self.status(), {"state": "online", "last_seen": 1800000000.0, "os": "iOS", "checked": NOW})
        self.assertEqual(self.status(Online=False)["state"], "offline")
        self.assertEqual(self.status(Online=False)["last_seen"], 1800000000)
        self.assertIsNone(self.status(Online=False, LastSeen="0001-01-01T00:00:00Z")["last_seen"])
        for raw, label in [("ios", "iOS"), ("android", "Android"), ("macOS", "macOS"),
                           ("linux", "Linux"), ("windows", "Windows"), ("plan9", "other"),
                           ("<script>", "other"), (None, None), (3, None), ([], None)]:
            with self.subTest(os=raw):
                self.assertEqual(self.status(OS=raw)["os"], label)

    def test_last_seen_strict_rfc3339_and_boundaries(self):
        for value in ["0001-01-01T00:00:00Z", "1999-12-31T23:59:59Z", "2027-01-15T10:40:01Z",
                      "junk", "2020-01-01", "2020-01-01T00:00:00", "2020-01-01 00:00:00Z",
                      "20200101T000000Z", "2020-02-30T00:00:00Z", None, 1, {}, []]:
            with self.subTest(value=value):
                self.assertIsNone(self.status(LastSeen=value)["last_seen"])
        for value in ["2020-01-01T00:00:00+00:60", "2020-01-01T00:00:00+24:00"]:
            self.assertIsNone(self.status(LastSeen=value)["last_seen"])
        for value, epoch in [("2000-01-01T00:00:00Z", 946684800),
                             ("2027-01-15T10:40:00Z", NOW),
                             ("2027-01-15T11:40:00+01:00", NOW),
                             ("2020-01-01T00:00:00+23:59", 1577750460),
                             ("2020-01-01T00:00:00-23:59", 1577923140),
                             ("2027-01-15T10:39:59.5Z", NOW - .5)]:
            self.assertEqual(self.status(LastSeen=value)["last_seen"], epoch)

    def test_missing_fields_and_online_requires_boolean(self):
        for value in [None, 0, 1, "true", "false", [], {}]:
            self.assertEqual(self.status(Online=value)["state"], "unknown")
        r, _, _ = self.read(peers=[{"HostName": "POCKET-DEVICE"}])
        self.assertEqual(r[0]["presence"], {"state": "unknown", "last_seen": None, "os": None, "checked": NOW})

    def test_last_seen_accepts_offset_hours_09_and_19(self):
        for zone, epoch in [("+09:00", 1577804400), ("-09:00", 1577869200),
                            ("+19:00", 1577768400), ("-19:00", 1577905200)]:
            with self.subTest(zone=zone):
                self.assertEqual(self.status(LastSeen="2020-01-01T00:00:00" + zone)["last_seen"], epoch)

    def test_binary_order_uses_literal_app_path_then_command_fallback(self):
        runner = mock.Mock(side_effect=[FileNotFoundError("invented"),
                                       json.dumps({"Peer": {"x": PEER}}).encode()])
        result, _, logs = self.read(runner=runner)
        self.assertEqual(result[0]["presence"]["state"], "online")
        self.assertEqual(logs, [])
        self.assertEqual(runner.call_args_list, [
            mock.call([binary, "status", "--json"], timeout=5, max_bytes=LIMIT)
            for binary in EXPECTED_BINARIES])

    def test_fractional_last_seen_matches_python39_to_the_microsecond(self):
        def python39(value):
            if value.endswith(('Z', 'z')):
                raise ValueError('timezone unsupported by Python 3.9')
            fraction = re.search(r"\.([0-9]+)", value)
            if fraction and len(fraction[1]) not in (3, 6):
                raise ValueError("fraction unsupported by Python 3.9")
            return datetime.fromisoformat(value)

        for parser in (datetime.fromisoformat, python39):
            with mock.patch.object(self.p, "datetime") as dates:
                dates.fromisoformat.side_effect = parser
                for fraction, expected in [("5", 1800000000.5), ("123", 1800000000.123),
                                           ("123456", 1800000000.123456),
                                           ("1234569", 1800000000.123456),
                                           ("987654999", 1800000000.987654)]:
                    for clock, zone in [("08:00:00", "Z"), ("09:00:00", "+01:00"),
                                        ("07:00:00", "-01:00")]:
                        value = "2027-01-15T" + clock + "." + fraction + zone
                        with self.subTest(parser=parser.__name__, value=value):
                            self.assertEqual(self.status(LastSeen=value)["last_seen"], expected)

    def test_rfc3339_offset_ranges_do_not_depend_on_platform_parser_leniency(self):
        # Some Python versions normalise out-of-range offset components.
        with mock.patch.object(self.p, "datetime") as parser:
            parser.fromisoformat.return_value.astimezone.return_value.timestamp.return_value = NOW
            for value in ["2020-01-01T00:00:00+00:60", "2020-01-01T00:00:00-24:00",
                          "2020-01-01T00:00:00.5+24:00", "2020-01-01T00:00:00.5junkZ",
                          "2020-01-01T00:00:00.5 Z", "2020-01-01T00:00:00.Z",
                          "2020-01-01T00:00:00.5z", "2020-01-01T00:00:00,5Z",
                          "2020-01-01t00:00:00Z", "2020-01-01T00:00:00+00:00:30",
                          "2020-01-01T00:00:00+00:00trailing", "2020-01-01T00:00:00Z\n"]:
                self.assertIsNone(self.p.last_seen(value, NOW))
            parser.fromisoformat.assert_not_called()

    def test_exactly_one_peer_dns_or_casefolded_hostname_never_self(self):
        for peers in [[], [dict(PEER, DNSName="other.test", HostName="other")], [PEER, PEER],
                      [dict(PEER, DNSName="pocket-device-extra.test" )],
                      [dict(PEER, DNSName="x.pocket-device.test")], [dict(PEER, DNSName=None, HostName=3)]]:
            self.assertEqual(self.read(peers=peers)[0][0]["presence"]["state"], "unknown")
        for peer in [dict(PEER, DNSName="pocket-device"), dict(PEER, HostName="POCKET-DEVICE", DNSName=[]),
                     dict(PEER, HostName="POCKET-DEVICE")]:
            self.assertEqual(self.read(peers=[peer])[0][0]["presence"]["state"], "online")

    def test_config_full_label_validation_and_no_unneeded_run(self):
        for name in ["", "A", "a.b", "a b", "a\n", "a_", "x" * 64, 1, None, [], {}]:
            r, runner, _ = self.read(machines=[dict(PHONE, presence={"tailscale": name})])
            self.assertEqual(r[0]["presence"]["state"], "unknown")
            runner.assert_not_called()
        for config in [None, [], "x", {}, {"tailscale": None}]:
            self.read(machines=[dict(PHONE, presence=config)])[1].assert_not_called()
        for name in ["a", "x" * 63, "a-1"]:
            r, runner, _ = self.read(machines=[dict(PHONE, presence={"tailscale": name})], peers=[dict(PEER, HostName=name, DNSName=None)])
            self.assertEqual(r[0]["presence"]["state"], "online")
            self.assertEqual(runner.call_count, 1)
        self.read(machines=[])[1].assert_not_called()
        self.read(machines=[{"id": "alpha"}])[1].assert_not_called()
        plain = {"id": "alpha", "host": "none"}
        self.assertEqual(self.read(machines=[plain])[0], [plain])
        r, runner, _ = self.read(machines=[PHONE, dict(PHONE, id="invalid", presence={"tailscale": ""})],
                                 peers=[PEER, {"DNSName": ".example.test", "Online": True}])
        self.assertEqual(r[1]["presence"]["state"], "unknown")
        self.assertEqual(runner.call_count, 1)

    def test_eligibility_and_private_configuration_removed(self):
        entries = [dict(PHONE, host="alpha"), dict(PHONE, host="none", collector={}),
                   dict(PHONE, collector=None), {k: v for k, v in PHONE.items() if k != "host"}]
        for entry in entries:
            r, runner, _ = self.read(machines=[entry])
            self.assertNotIn("presence", r[0])
            self.assertNotIn("collector", r[0])
            self.assertEqual(r[0].get("host"), entry.get("host"))
            runner.assert_not_called()
        original = dict(PHONE, agents=[{"name": "not-an-agent"}])
        before = copy.deepcopy(original)
        r, _, _ = self.read(machines=[original])
        self.assertEqual(original, before)
        self.assertNotIn("host", r[0])
        self.assertNotIn("agents", r[0])

    def test_all_phones_share_one_run_and_errors_only_name_failure_kind(self):
        for raw, reason in [(b"not-json canary-key", "json"), (b"x" * (LIMIT + 1), "output limit"),
                            (b"[]", "shape"), (b"{}", "shape"), (b'{"Peer": []}', "shape"),
                            (b'{"Peer": {"x": null}}', "shape"), (b'{"Peer": {"x": []}}', "shape"),
                            (b'"x"', "shape"), (b'\xff', "json")]:
            with self.subTest(reason=reason, length=len(raw)):
                r, runner, logs = self.read(raw=raw, machines=[PHONE, dict(PHONE, id="phone-2")])
                self.assertTrue(all(m["presence"] == {"state": "unknown", "last_seen": None, "os": None, "checked": NOW} for m in r))
                self.assertEqual(runner.call_count, 1)
                self.assertEqual(logs, ["presence failed: " + reason])
        for error, kind in [(subprocess.TimeoutExpired("canary-key", 5), "timeout"),
                            (self.p.OutputLimit(), "output limit"),
                            (OSError("canary-key"), "run"),
                            (subprocess.CalledProcessError(1, "canary-key", output=b"secret"), "run")]:
            runner = mock.Mock(side_effect=error)
            r, _, logs = self.read(runner=runner)
            self.assertEqual(r[0]["presence"]["state"], "unknown")
            self.assertEqual(logs, ["presence failed: " + kind])
        runner = mock.Mock(side_effect=[FileNotFoundError("secret"), json.dumps({"Peer": {"x": PEER}}).encode()])
        self.assertEqual(self.read(runner=runner)[0][0]["presence"]["state"], "online")
        self.assertEqual(runner.call_args_list[1].args[0], ["tailscale", "status", "--json"])
        missing = mock.Mock(side_effect=FileNotFoundError("secret"))
        self.assertEqual(self.read(runner=missing)[2], ["presence failed: missing binary"])
        self.assertEqual(missing.call_count, 2)

    def test_exact_output_boundary_and_privacy_canary(self):
        raw = json.dumps({"Peer": {"x": PEER, "other": {"DNSName": "other-peer-canary.example.test", "Online": True}},
                          "Self": PEER, "User": {"x": "canary@example.test"}}).encode()
        r, _, logs = self.read(raw=raw + b" " * (LIMIT - len(raw)))
        self.assertEqual(r[0]["presence"]["state"], "online")
        text = json.dumps(r) + repr(logs)
        for canary in ["192.0.2.91", "canary-key", "canary-user", "canary@example.test", "pocket-device", "different", "example.test", "other-peer-canary"]:
            self.assertNotIn(canary, text)

    def test_startup_reports_only_ignored_entry_id_and_reason(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            entries = [dict(PHONE, id="alpha", host="alpha"), dict(PHONE, id="bravo", collector={}), PHONE,
                       {"id": "charlie", "host": "alpha"}]
            (folder / "dashboard.json").write_text(json.dumps({"machines": entries}))
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                self.assertIsNone(live.start_hub(folder, mock.Mock(), mock.Mock()))
            self.assertEqual(stdout.getvalue(), 'presence ignored: "alpha": host must be none\npresence ignored: "bravo": collector must be absent\n')

    def test_refresh_filters_payload_page_and_metrics_without_changing_regular_probe(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            ordinary = {"id": "alpha", "name": "Alpha", "host": "alpha", "presence": {"tailscale": "private-regular"}}
            (folder / "dashboard.json").write_text(json.dumps({"machines": [dict(PHONE, agents=[{"name": "fake"}]), ordinary]}))
            runs = []
            real_probe = snapshot.probe
            def safe_probe(host, folder):
                if host == "none":
                    return real_probe(host, folder)
                runs.append(host)
                return {"ok": False}
            raw = json.dumps({"Peer": {"x": PEER, "other": {"DNSName": "other-peer-canary.example.test"}},
                              "Self": PEER, "User": {"x": "canary@example.test"}}).encode()
            with mock.patch.dict(live.STATE, hub=None), mock.patch("snapshot.probe", side_effect=safe_probe), \
                    mock.patch.object(self.p, "run_status", return_value=raw), \
                    mock.patch("live.time.time", return_value=NOW):
                live.refresh(folder)
                payload, page = live.STATE["payload"], live.STATE["page"]
            self.assertEqual(runs, ["alpha"])
            body = json.loads(payload)
            self.assertEqual(body["machines"][0]["presence"]["state"], "online")
            self.assertNotIn("presence", body["machines"][1])
            self.assertNotIn("phone", body["metrics"])
            self.assertIn("alpha", body["metrics"])
            for text in [payload.decode(), page.decode()]:
                for canary in ["pocket-device", "private-regular", "192.0.2.91", "canary-key", "canary@example.test", "different", "other-peer-canary"]:
                    self.assertNotIn(canary, text)

    def test_python39_syntax(self):
        for name in ["presence.py", "live.py", "build.py"]:
            ast.parse((ROOT / "skill" / "scripts" / name).read_text(), feature_version=(3, 9))

    def test_bounded_runner_closes_stdin_discards_stderr_and_reaps(self):
        for chunks, code, error in [([b"{}", b""], 0, None), ([b"abcde"], 0, self.p.OutputLimit),
                                    ([b"abcd", b""], 0, None), ([b""], 1, subprocess.CalledProcessError)]:
            process = mock.Mock(stdout=mock.Mock(), **{"poll.return_value": None, "wait.return_value": code})
            selector = mock.MagicMock()
            selector.__enter__.return_value = selector
            selector.select.return_value = [(mock.Mock(), 1)]
            with mock.patch.object(self.p.subprocess, "Popen", return_value=process) as popen, \
                    mock.patch.object(self.p.selectors, "DefaultSelector", return_value=selector), \
                    mock.patch.object(self.p.os, "read", side_effect=chunks) as read:
                if error:
                    with self.assertRaises(error):
                        self.p.run_status(["fake", "status", "--json"], timeout=5, max_bytes=4)
                else:
                    self.assertEqual(self.p.run_status(["fake", "status", "--json"], timeout=5, max_bytes=4), b"".join(chunks))
                popen.assert_called_once_with(["fake", "status", "--json"], stdin=subprocess.DEVNULL,
                                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                self.assertTrue(all(call.args[1] <= 5 for call in read.call_args_list))
                self.assertTrue(all(call.kwargs["timeout"] <= 5 for call in process.wait.call_args_list))
                process.stdout.close.assert_called_once()
                process.kill.assert_called_once()
                self.assertTrue(selector.select.called)
                self.assertTrue(all(0 < call.args[0] <= 5 for call in selector.select.call_args_list))

    def test_bounded_runner_never_requests_more_than_65536_bytes_per_read(self):
        process = mock.Mock(stdout=mock.Mock(), **{"poll.return_value": 0, "wait.return_value": 0})
        selector = mock.MagicMock()
        selector.__enter__.return_value = selector
        selector.select.return_value = [(mock.Mock(), 1)]
        chunks = [b"x" * 65536, b"y" * 65536, b"z", b""]
        with mock.patch.object(self.p.subprocess, "Popen", return_value=process), \
                mock.patch.object(self.p.selectors, "DefaultSelector", return_value=selector), \
                mock.patch.object(self.p.os, "read", side_effect=chunks) as read:
            self.assertEqual(self.p.run_status(["fake"], timeout=5, max_bytes=LIMIT), b"".join(chunks))
        self.assertEqual(read.call_count, len(chunks))
        self.assertTrue(all(0 < call.args[1] <= 65536 for call in read.call_args_list), read.call_args_list)
        process.stdout.close.assert_called_once()

    def test_bounded_runner_timeout_while_reading_or_waiting(self):
        for waiting in [False, True]:
            process = mock.Mock(stdout=mock.Mock(), **{"poll.return_value": None})
            process.wait.side_effect = [subprocess.TimeoutExpired("fake", 5), 0] if waiting else None
            selector = mock.MagicMock()
            selector.__enter__.return_value = selector
            selector.select.return_value = [(mock.Mock(), 1)]
            clock = [0, 0, 0, 0] if waiting else [0, 6]
            with mock.patch.object(self.p.subprocess, "Popen", return_value=process), \
                    mock.patch.object(self.p.selectors, "DefaultSelector", return_value=selector), \
                    mock.patch.object(self.p.os, "read", return_value=b""), \
                    mock.patch.object(self.p.time, "monotonic", side_effect=clock):
                with self.assertRaises(subprocess.TimeoutExpired):
                    self.p.run_status(["fake"], timeout=5, max_bytes=4)
                process.kill.assert_called_once()
                process.stdout.close.assert_called_once()

    def test_bounded_runner_empty_select_and_already_exited_cleanup(self):
        process = mock.Mock(stdout=mock.Mock(), **{"poll.return_value": 0, "wait.return_value": 0})
        selector = mock.MagicMock()
        selector.__enter__.return_value = selector
        selector.select.return_value = []
        with mock.patch.object(self.p.subprocess, "Popen", return_value=process), \
                mock.patch.object(self.p.selectors, "DefaultSelector", return_value=selector):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.p.run_status(["fake"], timeout=5, max_bytes=4)
            process.kill.assert_not_called()
            process.stdout.close.assert_called_once()

    def test_bounded_runner_deadline_equality_never_reads(self):
        process = mock.Mock(stdout=mock.Mock(), **{"poll.return_value": 0})
        selector = mock.MagicMock()
        selector.__enter__.return_value = selector
        selector.select.return_value = []
        with mock.patch.object(self.p.subprocess, "Popen", return_value=process), \
                mock.patch.object(self.p.selectors, "DefaultSelector", return_value=selector), \
                mock.patch.object(self.p.time, "monotonic", side_effect=[0, 5]):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.p.run_status(["fake"], timeout=5, max_bytes=4)
            selector.select.assert_not_called()

    def test_pipe_closed_even_if_kill_or_reap_raises(self):
        for step in ['kill', 'wait']:
            with self.subTest(step=step):
                process = mock.Mock(stdout=mock.Mock(), **{'poll.return_value': None})
                getattr(process, step).side_effect = OSError('invented cleanup error')
                with mock.patch.object(self.p.subprocess, 'Popen', return_value=process), \
                        mock.patch.object(self.p.selectors, 'DefaultSelector'), \
                        mock.patch.object(self.p.time, 'monotonic', side_effect=[0, 5]):
                    with self.assertRaises(OSError):
                        self.p.run_status(['fake'], timeout=5, max_bytes=4)
                process.stdout.close.assert_called_once()

    def test_default_log_lines_flush_without_disclosing_configuration(self):
        for startup, expected in [(True, 'presence ignored: "alpha": host must be none\n'),
                                  (False, 'presence failed: json\n')]:
            with self.subTest(startup=startup):
                stream = io.StringIO()
                output = mock.Mock(wraps=stream)
                with mock.patch.object(sys, 'stdout', output):
                    if startup:
                        self.p.warn_ignored([dict(PHONE, id='alpha', host='alpha')])
                    else:
                        self.p.payload([PHONE], NOW, runner=mock.Mock(return_value=b'not json'))
                self.assertEqual(stream.getvalue(), expected)
                output.flush.assert_called_once()

    def test_total_deadline_includes_wait_and_accepts_exact_budget(self):
        for end, expected in [(5, 0), (5.1, 0)]:
            with self.subTest(end=end):
                process = mock.Mock(stdout=mock.Mock(), **{'poll.return_value': 0, 'wait.return_value': 0})
                selector = mock.MagicMock()
                selector.__enter__.return_value = selector
                selector.select.return_value = [(mock.Mock(), 1)]
                with mock.patch.object(self.p.subprocess, 'Popen', return_value=process), \
                        mock.patch.object(self.p.selectors, 'DefaultSelector', return_value=selector), \
                        mock.patch.object(self.p.os, 'read', return_value=b''), \
                        mock.patch.object(self.p.time, 'monotonic', side_effect=[0, 4.9, end]):
                    self.assertEqual(self.p.run_status(['fake'], timeout=5, max_bytes=4), b'')
                self.assertAlmostEqual(selector.select.call_args.args[0], .1)
                process.wait.assert_called_once_with(timeout=expected)

    def test_deep_json_keeps_refresh_and_other_machines_intact(self):
        raw = b'[' * 200000 + b']' * 200000
        self.assertLess(len(raw), LIMIT)
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            ordinary = {'id': 'alpha', 'name': 'Alpha', 'host': 'alpha', 'agents': []}
            data = {'machines': [PHONE, ordinary]}
            metrics = {'taken': '2027-01-15T08:00:00Z', 'alpha': {'ok': False}}
            with mock.patch.dict(live.STATE, hub=None), \
                    mock.patch.object(live, 'collect', return_value=(data, metrics)), \
                    mock.patch.object(self.p, 'run_status', return_value=raw), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                live.refresh(folder)
                body = json.loads(live.STATE['payload'])
            self.assertEqual(body['machines'][0]['presence']['state'], 'unknown')
            self.assertEqual(body['machines'][1], ordinary)
            self.assertEqual(body['metrics']['alpha'], {'ok': False})
            self.assertEqual(output.getvalue(), 'presence failed: json\n')


@isolated_registry
class PresenceRunnerTests(unittest.TestCase):
    """Only invented Python children run here, never a probe or Tailscale binary."""

    def setUp(self):
        self.p = __import__('presence')

    def child(self, code, timeout=5, cap=100):
        return self.p.run_status([sys.executable, '-I', '-c', code], timeout=timeout, max_bytes=cap)

    def test_signal_terminated_real_child_gives_unknown_even_after_valid_json(self):
        raw = json.dumps({"Peer": {"x": PEER}}).encode()
        code = "import os, signal; os.write(1, " + repr(raw) + "); os.kill(os.getpid(), signal.SIGTERM)"
        real_popen = subprocess.Popen
        children, logs = [], []

        def start(argv, **kwargs):
            self.assertEqual(argv, [EXPECTED_BINARIES[0], "status", "--json"])
            child = real_popen([sys.executable, "-I", "-c", code], **kwargs)
            children.append(child)
            return child

        try:
            with mock.patch.object(self.p.subprocess, "Popen", side_effect=start):
                result = self.p.payload([copy.deepcopy(PHONE)], NOW, log=logs.append)
            self.assertEqual(len(children), 1)
            self.assertEqual(children[0].returncode, -signal.SIGTERM)
            self.assertTrue(children[0].stdout.closed)
            self.assertEqual(result[0]["presence"],
                             {"state": "unknown", "last_seen": None, "os": None, "checked": NOW})
            self.assertEqual(logs, ["presence failed: run"])
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=5)
                child.stdout.close()

    def test_real_selector_and_exact_output_boundaries(self):
        started = time.monotonic()
        self.assertEqual(self.child("import sys; assert sys.stdin.read() == ''; print('{}', end='')"), b'{}')
        self.assertLess(time.monotonic() - started, 1)
        for cap in [100, LIMIT]:
            with self.subTest(cap=cap):
                self.assertEqual(len(self.child('import os; os.write(1, b"x" * ' + str(cap) + ')', cap=cap)), cap)
                with self.assertRaises(self.p.OutputLimit):
                    self.child('import os; os.write(1, b"x" * ' + str(cap + 1) + ')', cap=cap)

    def test_real_read_and_exit_wait_share_one_total_deadline(self):
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            self.child('import os, time; time.sleep(.55); os.write(1, b"{}"); os.close(1); time.sleep(.7)', timeout=.8)
        elapsed = time.monotonic() - started
        self.assertGreaterEqual(elapsed, .7)
        self.assertLess(elapsed, 1.05)

    def test_timeout_and_output_limit_kill_and_reap_the_real_child(self):
        real_popen = subprocess.Popen
        for code, error in [('import time; time.sleep(30)', subprocess.TimeoutExpired),
                            ('import os, time; os.write(1, b"x" * 101); time.sleep(30)', self.p.OutputLimit)]:
            with self.subTest(error=error.__name__):
                children = []
                def start(*args, **kwargs):
                    child = real_popen(*args, **kwargs)
                    children.append(child)
                    return child
                try:
                    with mock.patch.object(self.p.subprocess, 'Popen', side_effect=start):
                        with self.assertRaises(error):
                            self.child(code, timeout=.3)
                    self.assertEqual(len(children), 1)
                    child = children[0]
                    with self.assertRaises(ChildProcessError):
                        os.waitpid(child.pid, os.WNOHANG)
                    self.assertIsNotNone(child.returncode)
                    self.assertNotEqual(child.returncode, 0)
                    self.assertTrue(child.stdout.closed)
                finally:
                    for child in children:
                        if child.poll() is None:
                            child.kill()
                        child.wait(timeout=5)
                        child.stdout.close()


if __name__ == "__main__":
    unittest.main()
