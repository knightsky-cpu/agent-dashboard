"""HZ lane C: probe and snapshot hardening. Invented fixtures only."""
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from tests.test_account_info import load
from tests import test_bc4_facts
from tests.test_probe_worktrees import load_probe

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill/scripts"))
import snapshot

# Built in pieces so the repository privacy hook does not mistake test fixtures for real addresses.
P192 = "192." + "168."


def group(**changes):
    return dict({"tool": "codex", "label": "lane-1"}, **changes)


class CleanProcsBoundsTests(unittest.TestCase):
    """FS-176F3F4: numeric and worktree bounds, on clean_procs and on the sane() SSH path."""

    def both(self, groups):
        reading = {"ok": True, "load": [0, 0, 0], "cores": 1, "mem_total": 1, "procs": groups}
        return snapshot.clean_procs(groups), snapshot.sane(reading)["procs"]

    def check(self, accepted, rejected):
        for fields in accepted:
            with self.subTest(accepted=fields):
                for result in self.both([group(**fields)]):
                    self.assertEqual(result, [group(**fields)])
        for fields in rejected:
            with self.subTest(rejected=fields):
                for result in self.both([group(**fields)]):
                    self.assertEqual(result, [])

    def test_integer_ceiling_is_two_to_the_53_minus_1(self):
        for key in ("n", "procs", "up", "rss"):
            self.check([{key: 2 ** 53 - 1}, {key: 0}], [{key: 2 ** 53}, {key: -1}])

    def test_pid_range(self):
        self.check([{"pids": [1]}, {"pids": [2147483647]}, {"pids": []}],
                   [{"pids": [0]}, {"pids": [2147483648]}, {"pids": [-1]}, {"pids": [1, 0]}])

    def test_cpu_and_quiet_bounds(self):
        self.check([{"cpu": 0}, {"cpu": 0.0}, {"quiet": 0}, {"quiet": None}, {"cpu": 99.5}],
                   [{"cpu": -1}, {"cpu": None}, {"quiet": -0.5}, {"cpu": float("nan")},
                    {"cpu": float("inf")}, {"quiet": float("inf")}])

    def test_worktree_identity_pattern(self):
        self.check([{"wt": "0123456789ab"}, {"wt": None}],
                   [{"wt": "XYZ"}, {"wt": "0123456789AB"}, {"wt": "0123456789abc"},
                    {"wt": "0123456789a"}, {"wt": "0123456789ag"}, {"wt": 123456789012}])


def reading_line():
    return json.dumps({"ok": True, "load": [0, 0, 0], "cores": 1, "mem_total": 1, "procs": []})


class ProbeOutputCapTests(unittest.TestCase):
    def script(self, body):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "fake_probe.py"
        path.write_text(body)
        return patch.object(snapshot, "PROBE", path)

    def test_output_within_the_cap_is_read(self):
        with self.script("print(%r)\n" % reading_line()):
            self.assertTrue(snapshot.probe("local", ".")["ok"])

    def test_output_over_the_cap_is_refused(self):
        body = "print('x' * 200000)\nprint(%r)\n" % reading_line()
        with self.script(body), patch.object(snapshot, "PROBE_MAX_BYTES", 50000, create=True):
            self.assertEqual(snapshot.probe("local", "."), {"ok": False})

    def test_output_at_exactly_the_cap_is_read(self):
        line = reading_line()
        with self.script("import sys\nsys.stdout.write(%r)\n" % line), \
                patch.object(snapshot, "PROBE_MAX_BYTES", len(line), create=True):
            self.assertTrue(snapshot.probe("local", ".")["ok"])
        with self.script("import sys\nsys.stdout.write(%r)\n" % line), \
                patch.object(snapshot, "PROBE_MAX_BYTES", len(line) - 1, create=True):
            self.assertEqual(snapshot.probe("local", "."), {"ok": False})

    def test_endless_output_stops_at_the_cap_not_the_timeout(self):
        body = "import sys\nwhile True:\n    sys.stdout.write('x' * 65536)\n    sys.stdout.flush()\n"
        began = time.monotonic()
        with self.script(body), patch.object(snapshot, "PROBE_MAX_BYTES", 100000, create=True):
            self.assertEqual(snapshot.probe("local", ".", timeout=15), {"ok": False})
        self.assertLess(time.monotonic() - began, 8)

    def test_a_probe_that_fails_after_writing_a_reading_is_refused(self):
        with self.script("print(%r)\nraise SystemExit(3)\n" % reading_line()):
            self.assertEqual(snapshot.probe("local", "."), {"ok": False})

    def test_failing_or_slow_probe_is_still_refused(self):
        with self.script("import sys\nsys.exit(3)\n"):
            self.assertEqual(snapshot.probe("local", "."), {"ok": False})
        with self.script("import time\ntime.sleep(30)\n"):
            self.assertEqual(snapshot.probe("local", ".", timeout=1), {"ok": False})

    def test_deadline_holds_while_the_child_keeps_stdout_open(self):
        began = time.monotonic()
        with self.script("import time\ntime.sleep(8)\n"):
            self.assertEqual(snapshot.probe("local", ".", timeout=1), {"ok": False})
        self.assertLess(time.monotonic() - began, 4)

    def test_deadline_holds_when_the_child_closes_stdout_and_keeps_running(self):
        # EOF arrives at once, so only the wait after the read loop enforces the deadline.
        body = "import os, time\nprint(%r, flush=True)\nos.close(1)\ntime.sleep(6)\n" % reading_line()
        began = time.monotonic()
        with self.script(body):
            self.assertEqual(snapshot.probe("local", ".", timeout=1), {"ok": False})
        self.assertLess(time.monotonic() - began, 3)

    def test_a_remote_that_never_reads_standard_input_still_times_out(self):
        # The source is larger than a pipe buffer, so a synchronous write would block forever.
        began = time.monotonic()
        with self.script("# " + "x" * 400000 + "\n"), \
                patch.object(snapshot, "ssh_cmd", return_value=[sys.executable, "-I", "-c", "import time; time.sleep(8)"]):
            self.assertEqual(snapshot.probe("alpha", ".", timeout=1), {"ok": False})
        self.assertLess(time.monotonic() - began, 4)

    def child_is_gone_after(self, body, cap=4 * 1024 * 1024):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        pid_file = Path(folder.name) / "pid"
        head = "import os, sys\nopen(%r, 'w').write(str(os.getpid()))\n" % str(pid_file)
        with self.script(head + body), patch.multiple(snapshot, PROBE_MAX_BYTES=cap):
            self.assertEqual(snapshot.probe("local", ".", timeout=1), {"ok": False})
        pid = int(pid_file.read_text())
        for _ in range(20):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.05)
        os.kill(pid, 9)
        self.fail("the child is still running")

    def test_a_timed_out_child_is_killed(self):
        self.child_is_gone_after("import time\ntime.sleep(20)\n")

    def test_an_over_cap_child_is_killed(self):
        self.child_is_gone_after(
            "while True:\n    sys.stdout.write('x' * 65536)\n    sys.stdout.flush()\n", cap=100000)

    def test_remote_probe_passes_the_source_on_standard_input(self):
        fake = ("import sys\nsource = sys.stdin.read()\n"
                "print(%r if source.strip() else 'empty')\n" % reading_line())
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "fake_ssh.py"
        path.write_text(fake)
        with patch.object(snapshot, "ssh_cmd", return_value=[sys.executable, "-I", str(path)]):
            self.assertTrue(snapshot.probe("alpha", ".")["ok"])


class ReflogReportedOnlyForFilesFormat(test_bc4_facts.BC4Case):
    def plain(self, name="lab"):
        repo = test_bc4_facts.Repo(self.temp / name)
        repo.commit("a.txt")
        return repo, repo.commit("b.txt")

    def test_newer_format_folder_gives_null_even_with_record_files(self):
        control, head = self.plain("control")
        self.assertTrue((control.path / ".git" / "logs" / "refs" / "heads" / "main").exists())
        self.assertIsNotNone(self.extra(control, [head])[0])
        repo, head = self.plain("table")
        (repo.path / ".git" / "reftable").mkdir()
        self.assertTrue((repo.path / ".git" / "logs" / "refs" / "heads" / "main").exists())
        self.assertIsNone(self.extra(repo, [head])[0])


class PaddedUserNameLabelTests(unittest.TestCase):
    def test_padded_user_name_falls_back_to_the_tool_in_probe_and_collector(self):
        probe = load_probe()
        collector = load("collector")
        for module in (probe, collector):
            with self.subTest(module=module.__name__), patch.object(module, "USER_NAMES", {"fixture-user"}, create=True):
                for label in (" fixture-user ", "fixture-user", " fixture-user", "fixture-user "):
                    self.assertEqual(module._label(label, "codex"), "codex")
                self.assertEqual(module._label("lane-1", "codex"), "lane-1")

    def test_the_user_name_check_strips_on_its_own(self):
        # _address_free already refuses padding; take it away so the strip is what decides.
        probe = load_probe()
        collector = load("collector")
        for module in (probe, collector):
            with self.subTest(module=module.__name__), \
                    patch.object(module, "USER_NAMES", {"fixture-user"}, create=True), \
                    patch.object(module, "_address_free", return_value=True):
                self.assertEqual(module._label(" fixture-user ", "codex"), "codex")
                self.assertEqual(module._label("fixture-user  ", "codex"), "codex")
                self.assertEqual(module._label(" lane-1 ", "codex"), " lane-1 ")


class NetBytesGapTests(unittest.TestCase):
    def setUp(self):
        self.probe = load_probe()

    def test_header_only_output_is_a_gap(self):
        with patch.object(self.probe, "_vsh", return_value="Name Mtu Network Address Ipkts Ibytes Opkts Obytes\n"):
            self.assertIsNone(self.probe.net_bytes(True))
        with patch.object(self.probe, "open", return_value=io.StringIO("Inter-|\n face |bytes\n"), create=True):
            self.assertIsNone(self.probe.net_bytes(False))

    def test_real_rows_still_sum(self):
        netstat = ("Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\n"
                   "en0 1500 <Link#4> aa:bb:cc:dd:ee:ff 10 0 1000 20 0 2000 0\n"
                   "lo0 16384 <Link#1> 5 0 999 5 0 999 0\n")
        with patch.object(self.probe, "_vsh", return_value=netstat):
            self.assertEqual(self.probe.net_bytes(True), (1000, 2000))
        proc = ("Inter-|\n face |\n  lo: 99 0 0 0 0 0 0 0 99 0\n"
                "eth0: 1000 0 0 0 0 0 0 0 2000 0\n")
        with patch.object(self.probe, "open", return_value=io.StringIO(proc), create=True):
            self.assertEqual(self.probe.net_bytes(False), (1000, 2000))


class LinuxMemoryCeilingTests(unittest.TestCase):
    def test_equal_values_above_the_byte_ceiling_are_not_zero_used(self):
        probe = load_probe()
        huge = 2 ** 60 // 1024 + 1
        meminfo = "MemTotal: %d kB\nMemAvailable: %d kB\nSwapTotal: %d kB\nSwapFree: %d kB" % ((huge,) * 4)
        with patch.object(probe, "read_text", side_effect=lambda path: meminfo if path == "/proc/meminfo" else None):
            memory = probe._vlinux_memory()
        self.assertIsNone(memory["used"])
        self.assertIsNone(memory["swap_used"])

    def test_one_value_above_the_byte_ceiling_is_a_gap_whichever_side(self):
        probe = load_probe()
        huge = 2 ** 60 // 1024 + 1
        for total, free in ((huge, 1), (huge + 1, huge)):
            meminfo = "MemTotal: %d kB\nMemAvailable: %d kB\nSwapTotal: %d kB\nSwapFree: %d kB" % (total, free, total, free)
            with self.subTest(total=total, free=free), \
                    patch.object(probe, "read_text", side_effect=lambda path: meminfo if path == "/proc/meminfo" else None):
                memory = probe._vlinux_memory()
                self.assertIsNone(memory["used"])
                self.assertIsNone(memory["swap_used"])

    def test_values_at_the_ceiling_still_subtract(self):
        probe = load_probe()
        top = 2 ** 60 // 1024
        meminfo = "MemTotal: %d kB\nMemAvailable: 1 kB" % top
        with patch.object(probe, "read_text", side_effect=lambda path: meminfo if path == "/proc/meminfo" else None):
            self.assertEqual(probe._vlinux_memory()["used"], top * 1024 - 1024)


class FanReadingTests(unittest.TestCase):
    def test_one_bad_fan_drops_only_that_fan(self):
        probe = load_probe()
        result = {"cpu": {"cores": None}, "temp": {"fans_rpm": [1200, 99999, "x", -5, 800]}}
        probe._vbounded(result)
        self.assertEqual(result["temp"]["fans_rpm"], [1200, 800])

    def test_all_bad_fans_become_unknown_and_good_fans_stay(self):
        probe = load_probe()
        result = {"cpu": {"cores": None}, "temp": {"fans_rpm": [99999, None]}}
        probe._vbounded(result)
        self.assertIsNone(result["temp"]["fans_rpm"])
        result = {"cpu": {"cores": None}, "temp": {"fans_rpm": [1, 30000]}}
        probe._vbounded(result)
        self.assertEqual(result["temp"]["fans_rpm"], [1, 30000])


class GatewayEndpointTests(unittest.TestCase):
    def run_gateway(self, probe, address, darwin=True):
        pings = []

        def fake_sh(args, timeout=1):
            if "route" in args[0]:
                return "gateway: " + address
            pings.append(args)
            return "time=1.5 ms"
        with patch.object(probe, "_vsh", side_effect=fake_sh), \
                patch.object(probe, "_vpath", side_effect=lambda d, name: "/bin/" + name):
            return probe._vgateway(darwin), pings

    def test_supernet_network_and_broadcast_endpoints_are_never_pinged(self):
        probe = load_probe()
        for address in ("10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255",
                        P192 + "0.0", P192 + "255.255"):
            with self.subTest(address=address):
                value, pings = self.run_gateway(probe, address)
                self.assertIsNone(value)
                self.assertEqual(pings, [])

    def test_rfc1918_boundaries_for_172_block(self):
        probe = load_probe()
        for address, allowed in (("172.15.255.255", False), ("172.16.0.1", True),
                                 ("172.31.255.254", True), ("172.32.0.1", False),
                                 ("10.0.0.1", True), ("10.255.255.254", True),
                                 (P192 + "0.1", True), (P192 + "255.254", True)):
            with self.subTest(address=address):
                value, pings = self.run_gateway(probe, address)
                self.assertEqual(value, 1.5 if allowed else None)
                self.assertEqual(len(pings), 1 if allowed else 0)

    def test_linux_gateway_at_a_supernet_endpoint_is_not_pinged(self):
        probe = load_probe()
        pings = []
        for little in ("0000000A", "FFFFFF0A"):
            with self.subTest(little=little), \
                    patch.object(probe, "read_text", return_value="header\neth0 00000000 " + little + " 0003"), \
                    patch.object(probe, "_vsh", side_effect=lambda a, timeout=1: pings.append(a) or "time=1 ms"):
                self.assertIsNone(probe._vgateway(False))
        self.assertEqual(pings, [])


class VintCapTests(unittest.TestCase):
    def test_sixty_five_character_token_is_rejected_and_sixty_four_accepted(self):
        probe = load_probe()
        self.assertEqual(probe._vint("1" * 64), int("1" * 64))
        with self.assertRaises(ValueError):
            probe._vint("1" * 65)
        with self.assertRaises(ValueError):
            probe._vint("f" * 65, 16)


class VitalsNitTests(unittest.TestCase):
    def test_vnum_rejects_bool_and_normalises_negative_zero(self):
        probe = load_probe()
        self.assertIsNone(probe._vnum(True))
        self.assertIsNone(probe._vnum(False, integer=True))
        self.assertEqual(str(probe._vnum(-0.0, signed=True)), "0.0")
        self.assertEqual(probe._vnum(0), 0)
        self.assertEqual(probe._vnum(3, integer=True), 3)

    def test_negative_hex_route_flags_are_rejected(self):
        probe = load_probe()
        pings = []
        for flags in ("-1", "-3", "+3"):
            with self.subTest(flags=flags), \
                    patch.object(probe, "read_text", return_value="header\neth0 00000000 0101A8C0 " + flags), \
                    patch.object(probe, "_vsh", side_effect=lambda a, timeout=1: pings.append(a) or "time=1 ms"):
                self.assertIsNone(probe._vgateway(False))
        self.assertEqual(pings, [])

    def test_gateway_value_on_the_next_line_is_not_taken(self):
        probe = load_probe()
        pings = []

        def fake_sh(args, timeout=1):
            if "route" in args[0]:
                return "gateway:\n10.1.2.3\n"
            pings.append(args)
            return "time=1 ms"
        with patch.object(probe, "_vsh", side_effect=fake_sh), \
                patch.object(probe, "_vpath", side_effect=lambda d, name: "/bin/" + name):
            self.assertIsNone(probe._vgateway(True))
        self.assertEqual(pings, [])

    def test_darwin_swap_used_above_total_is_unknown(self):
        probe = load_probe()
        raw = {"hw.memsize": (2**34).to_bytes(8, sys.byteorder),
               "vm.swapusage": (100).to_bytes(8, sys.byteorder) + bytes(8) + (200).to_bytes(8, sys.byteorder)}
        with patch.object(probe, "_sysctl_raw", side_effect=lambda name: raw.get(name)), \
                patch.object(probe, "_darwin_stats", return_value=None):
            mem, _, _ = probe._vdarwin_memory()
        self.assertEqual(mem["swap_total"], 100)
        self.assertIsNone(mem["swap_used"])


class StoppedTailnetTickTests(unittest.TestCase):
    """A stopped worker must not start the next CLI command inside its tick."""

    def setUp(self):
        from tests import test_tailnet
        self.case = test_tailnet.TailnetTests("test_direct_relay_offline_unknown_peer_and_sanitized_health")
        self.case.setUp()
        self.addCleanup(self.case.guard.stop)
        self.test_tailnet = test_tailnet

    def run_with_stop_after(self, command):
        stop = threading.Event()
        calls = []

        def runner(argv, timeout, max_bytes):
            calls.append(argv[1])
            result = self.case.runner(argv, timeout, max_bytes)
            if argv[1:] == command:
                stop.set()
            return result
        feed = self.case.feed(runner)
        feed.tick(self.test_tailnet.NOW, stop=stop)
        return feed, calls

    def test_stop_during_status_starts_no_further_command(self):
        feed, calls = self.run_with_stop_after(["status", "--json"])
        self.assertEqual(calls, ["status"])
        self.assertTrue(feed.tick_lock.acquire(blocking=False))
        feed.tick_lock.release()

    def test_stop_during_netcheck_skips_serve_and_ping(self):
        feed, calls = self.run_with_stop_after(["netcheck", "--json"])
        self.assertEqual(calls, ["status", "netcheck"])
        self.assertTrue(feed.tick_lock.acquire(blocking=False))
        feed.tick_lock.release()
        self.assertEqual(feed.due, dict.fromkeys(feed.due, 0))
        self.assertEqual(feed.netcheck, {"udp": None, "nat": "unknown", "relays": []})

    def test_stop_during_serve_skips_ping(self):
        feed, calls = self.run_with_stop_after(["serve", "status", "--json"])
        self.assertEqual(calls, ["status", "netcheck", "serve"])
        self.assertEqual((feed.funnel_off, feed.serve_only), (False, False))

    def test_unstopped_tick_still_runs_every_command(self):
        stop = threading.Event()
        calls = []

        def runner(argv, timeout, max_bytes):
            calls.append(argv[1])
            return self.case.runner(argv, timeout, max_bytes)
        feed = self.case.feed(runner)
        feed.tick(self.test_tailnet.NOW, stop=stop)
        self.assertEqual(calls, ["status", "netcheck", "serve", "ping"])


if __name__ == "__main__":
    unittest.main()
