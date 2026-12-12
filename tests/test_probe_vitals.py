"""MV1 invented OS readings; every I/O boundary is patched."""
from contextlib import ExitStack
import io
import os
import struct
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

REAL_CLOCK = time.perf_counter
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill/scripts"))
with patch("os.path.expanduser", return_value=str(ROOT / ".tmp/lane-mv/home")):
    import probe


class VitalsCase(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.text = {}
        self.paths = {}
        self.commands = []
        self.responses = {}
        self.now = 100.0
        self.stack.enter_context(patch.object(probe, "VITALS_CACHE", {}, create=True))
        self.stack.enter_context(patch.object(probe.time, "monotonic", side_effect=lambda: self.now))
        self.stack.enter_context(patch.object(probe.time, "time", return_value=2000))
        self.stack.enter_context(patch.object(probe, "open", side_effect=AssertionError("unpatched file"), create=True))
        self.stack.enter_context(patch.object(probe, "read_text", side_effect=lambda path: self.text.get(path)))
        self.stack.enter_context(patch.object(probe.glob, "glob", side_effect=lambda path: self.paths.get(path, [])))
        self.stack.enter_context(patch.object(probe, "sh", side_effect=self.command))
        self.stack.enter_context(patch.object(probe.shutil, "which", side_effect=lambda path: path if path == "/usr/bin/ping" else None))
        self.stack.enter_context(patch.object(probe.shutil, "disk_usage", return_value=SimpleNamespace(total=10000, free=2500)))
        # Device encodings differ by OS; use this host's inverse of major/minor.
        self.root_device = probe.os.makedev(8, 1)
        original_stat = probe.os.stat
        self.stack.enter_context(patch.object(probe.os, "stat", side_effect=lambda path, *a, **kw: SimpleNamespace(st_dev=self.root_device) if path == "/" else original_stat(path, *a, **kw)))
        self.stack.enter_context(patch.object(probe.os, "getloadavg", return_value=(0.1, 0.2, 0.3)))
        self.stack.enter_context(patch.object(probe, "core_ticks", return_value=[(20, 100), (30, 100)]))
        self.stack.enter_context(patch.object(probe, "net_bytes", return_value=(1000, 2000)))

    def command(self, args, **kwargs):
        self.commands.append((self.now, tuple(args)))
        return self.responses.get(tuple(args), "")

    def linux(self):
        self.text.update({
            "/proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB",
            "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0",
            "/proc/cpuinfo": "cpu MHz : 2000\ncpu MHz : 3000",
            "/proc/uptime": "1234.56 999.00",
            "/proc/diskstats": "8 0 sda 1 0 999 0 1 0 999 0\n8 1 sda1 1 0 100 0 1 0 200 0",
            "/proc/net/route": "Iface Destination Gateway Flags\neth0 00000000 012D170A 0003",
        })
        self.responses[("/usr/bin/ping", "-c", "1", "-W", "1", "10.23.45.1")] = "64 bytes: time=1.25 ms"


class GatewayTests(VitalsCase):
    def test_gateway_accepts_integer_built_rfc1918_address(self):
        # Removing the RFC 1918 /16 from the allow-list must reject this fixture.
        address = str(probe.ipaddress.IPv4Address(0xC0A80101))
        self.responses[("/sbin/route", "-n", "get", "default")] = "gateway: " + address
        self.text["/proc/net/route"] = "header\neth0 00000000 0101A8C0 0003"
        for darwin, binary, wait_flag in ((True, "/sbin/ping", "-t"), (False, "/usr/bin/ping", "-W")):
            with self.subTest(darwin=darwin):
                self.responses[(binary, "-c", "1", wait_flag, "1", address)] = "time=2.5 ms"
                self.assertEqual(probe._vgateway(darwin), 2.5)

    def test_gateway_only_pings_synthetic_private_ipv4(self):
        # All destinations here are invented parser fixtures, never contacted.
        rejected = ("0.0.0.0", "255.255.255.255", "224.0.0.1", "127.0.0.1",
                    "169.254.1.1", "203.0.113.1", "::1", "fd00::1",
                    "fe80::1%--flag", "fe80::1%eth0\x00evil", "-n", "broken")
        for value in rejected:
            with self.subTest(value=value):
                self.commands.clear()
                self.responses[("/sbin/route", "-n", "get", "default")] = "gateway: " + value
                self.assertIsNone(probe._vgateway(True))
                self.assertFalse(any(Path(args[0]).name == "ping" for _, args in self.commands))
        self.responses[("/sbin/route", "-n", "get", "default")] = "gateway: 10.23.45.2"
        self.responses[("/sbin/ping", "-c", "1", "-t", "1", "10.23.45.2")] = "time=2.5 ms"
        self.assertEqual(probe._vgateway(True), 2.5)
        for value in ("FFFFFFFF", "00000000", "0100007F", "010000E0", "0101FEA9"):
            self.commands.clear()
            self.text["/proc/net/route"] = "header\neth0 00000000 " + value + " 0003"
            self.assertIsNone(probe._vgateway(False))
            self.assertFalse(any(Path(args[0]).name == "ping" for _, args in self.commands))



class LinuxVitalsTests(VitalsCase):
    def test_disk_deltas_follow_each_patched_root_device(self):
        for minor, expected in ((1, (1024, 2048)), (2, (3072, 4096))):
            with self.subTest(minor=minor):
                probe.VITALS_CACHE.clear()
                self.root_device = probe.os.makedev(8, minor)
                self.linux()
                self.text["/proc/diskstats"] += "\n8 2 sda2 1 0 300 0 1 0 400 0"
                first = probe.vitals(False)["disk"]
                self.assertEqual((first["read_bps"], first["write_bps"]), (None, None))
                self.now += 2
                self.text["/proc/diskstats"] = (
                    "8 0 sda 1 0 99999 0 1 0 99999 0\n"
                    "8 1 sda1 1 0 104 0 1 0 208 0\n"
                    "8 2 sda2 1 0 312 0 1 0 416 0"
                )
                second = probe.vitals(False)["disk"]
                self.assertEqual((second["read_bps"], second["write_bps"]), expected)

    def test_below_zero_temperature_is_preserved(self):
        self.linux()
        hw = "/sys/class/hwmon/hwmon0"
        self.paths["/sys/class/hwmon/hwmon*"] = [hw]
        self.text.update({hw + "/name": "k10temp", hw + "/temp1_input": "-5000"})
        self.assertEqual(probe.vitals(False)["temp"]["cpu_c"], -5)

    def test_damaged_core_file_is_a_gap_and_other_readings_survive(self):
        self.linux()
        with patch.object(probe, "core_ticks", side_effect=IndexError("synthetic short row")):
            result = probe.vitals(False)
        self.assertIsNone(result["cpu"]["pct"])
        self.assertEqual(result["mem"]["total"], 1000 * 1024)

    def test_root_device_change_does_not_mix_io_counters(self):
        self.linux()
        probe.vitals(False)
        self.now += 2
        self.text["/proc/diskstats"] = "8 2 sda2 1 0 200 0 1 0 400 0"
        self.root_device = probe.os.makedev(8, 2)
        result = probe.vitals(False)
        self.assertEqual((result["disk"]["read_bps"], result["disk"]["write_bps"]), (None, None))
        self.now += 2
        self.text["/proc/diskstats"] = "8 2 sda2 1 0 204 0 1 0 408 0"
        result = probe.vitals(False)
        self.assertEqual((result["disk"]["read_bps"], result["disk"]["write_bps"]), (1024, 2048))

    def test_integer_sensors_do_not_truncate_fractional_readings(self):
        self.linux()
        hw = "/sys/class/hwmon/hwmon0"
        self.paths.update({"/sys/class/hwmon/hwmon*": [hw], hw + "/fan*_input": [hw + "/fan1_input"]})
        self.text[hw + "/fan1_input"] = "123.5"
        self.assertIsNone(probe.vitals(False)["temp"]["fans_rpm"])

    def test_source_failures_battery_bounds_fan_cap_and_gateway_rejection(self):
        self.linux()
        bat, hw = "/sys/class/power_supply/BAT0", "/sys/class/hwmon/hwmon0"
        self.paths.update({"/sys/class/power_supply/*": [bat], "/sys/class/hwmon/hwmon*": [hw], hw + "/fan*_input": [hw + "/fan%d_input" % n for n in range(10)]})
        self.text.update({bat + "/type": "Battery", bat + "/capacity": "101", bat + "/status": "unknown", hw + "/name": "coretemp", hw + "/temp1_label": "Package id 0", hw + "/temp1_input": "40000"})
        self.paths[hw + "/temp*_label"] = [hw + "/temp1_label"]
        for n in range(10):
            self.text[hw + "/fan%d_input" % n] = "1000"
        result = probe.vitals(False)
        self.assertEqual(result["battery"], {"pct": None, "charging": None})
        self.assertEqual(result["temp"]["cpu_c"], 40)
        self.assertEqual(len(result["temp"]["fans_rpm"]), 8)
        for route in ("Iface Destination Gateway Flags\neth0 00000000 FFFFFFFF 0000", "broken", "Iface Destination Gateway Flags\neth0 00000000 invalid 0003"):
            self.text["/proc/net/route"] = route
            self.now += 60
            self.assertIsNone(probe.vitals(False)["gw_ms"])
        self.assertEqual(len([args for at, args in self.commands if Path(args[0]).name == "ping"]), 1)

    def test_cheap_reader_cost_with_patched_inputs(self):
        self.linux()
        start = time.perf_counter()
        for n in range(500):
            self.now = 100 + n * 2
            probe.vitals(False)
        per_tick = (time.perf_counter() - start) / 500
        print("MV1 Linux patched reader: %.3f ms/tick (500 ticks)" % (per_tick * 1000))
        # Report measured cost; deterministic work/cadence checks tolerate slow hosts.
        self.assertEqual(probe.core_ticks.call_count, 500)
        self.assertEqual(probe.net_bytes.call_count, 500)
        self.assertEqual([at for at, args in self.commands if Path(args[0]).name == "ping"], list(range(100, 1100, 60)))

    def test_linux_fields_and_deltas_cover_only_root_disk(self):
        self.linux()
        first = probe.vitals(False)
        self.assertEqual(first["cpu"], {"pct": None, "cores": None, "mhz": 2500})
        self.assertEqual(first["mem"], {"used": 600 * 1024, "total": 1000 * 1024, "swap_used": 50 * 1024, "swap_total": 200 * 1024, "pressure": "normal"})
        self.assertEqual(first["disk"], {"used": 7500, "total": 10000, "read_bps": None, "write_bps": None})
        self.assertEqual(first["net"], {"rx_bps": None, "tx_bps": None})
        self.assertEqual((first["uptime_s"], first["load"], first["gw_ms"]), (1234, [0.1, 0.2, 0.3], 1.25))
        self.now += 2
        self.text["/proc/diskstats"] = "8 1 sda1 1 0 104 0 1 0 208 0"
        with patch.object(probe, "core_ticks", return_value=[(70, 200), (30, 200)]), patch.object(probe, "net_bytes", return_value=(1200, 2400)):
            second = probe.vitals(False)
        self.assertEqual(second["cpu"], {"pct": 25, "cores": [50, 0], "mhz": 2500})
        self.assertEqual(second["net"], {"rx_bps": 100, "tx_bps": 200})
        self.assertEqual((second["disk"]["read_bps"], second["disk"]["write_bps"]), (1024, 2048))
        self.assertEqual(second["gpu"], {"kind": "none"})

    def test_missing_malformed_and_reset_readings_are_gaps(self):
        self.linux()
        probe.vitals(False)
        self.now += 2
        self.text = dict.fromkeys(self.text, "broken")
        with patch.object(probe, "core_ticks", return_value=[]), patch.object(probe, "net_bytes", return_value=None), patch.object(probe.os, "getloadavg", side_effect=OSError), patch.object(probe.shutil, "disk_usage", side_effect=OSError):
            result = probe.vitals(False)
        for group in ("cpu", "mem", "disk", "net"):
            self.assertTrue(all(value is None for value in result[group].values()))
        self.assertIsNone(result["uptime_s"])
        self.assertIsNone(result["load"])
        self.now += 2
        with patch.object(probe, "core_ticks", return_value=[(1, 2)]), patch.object(probe, "net_bytes", return_value=(1, 2)):
            result = probe.vitals(False)
        self.assertIsNone(result["cpu"]["pct"])
        self.assertIsNone(result["net"]["rx_bps"])

    def test_pressure_levels_and_missing_components(self):
        self.linux()
        for text, expected in (("some avg10=10\nfull avg10=0", "warn"), ("some avg10=20\nfull avg10=10", "critical"), ("broken", None)):
            self.text["/proc/pressure/memory"] = text
            self.assertEqual(probe.vitals(False)["mem"]["pressure"], expected)
        self.text["/proc/meminfo"] = "MemTotal: 1000 kB\nSwapTotal: 200 kB"
        self.assertIsNone(probe.vitals(False)["mem"]["used"])
        self.assertIsNone(probe.vitals(False)["mem"]["swap_used"])

    def test_hwmon_amd_battery_and_gpu_power_priority(self):
        self.linux()
        hw, card, bat = "/sys/class/hwmon/hwmon0", "/sys/class/drm/card0/device", "/sys/class/power_supply/BAT0"
        self.paths.update({"/sys/class/hwmon/hwmon*": [hw], hw + "/fan*_input": [hw + "/fan1_input"], "/sys/class/drm/card[0-9]": [card[:-7]], card + "/hwmon/hwmon*": [hw], "/sys/class/power_supply/*": [bat]})
        self.text.update({hw + "/name": "k10temp", hw + "/temp1_input": "45000", hw + "/fan1_input": "1200", hw + "/power1_average": "12000000", card + "/vendor": "0x1002", card + "/gpu_busy_percent": "20", card + "/mem_info_vram_used": "100", card + "/mem_info_vram_total": "200", bat + "/type": "Battery", bat + "/capacity": "75", bat + "/status": "Discharging", bat + "/power_now": "5000000"})
        reading = probe.vitals(False)
        self.assertEqual(reading["gpu"], {"kind": "amd", "util_pct": 20, "vram_used": 100, "vram_total": 200})
        self.assertEqual(reading["temp"], {"cpu_c": 45, "gpu_c": 45, "fans_rpm": [1200]})
        self.assertEqual(reading["battery"], {"pct": 75, "charging": False})
        self.assertEqual(reading["power"], {"w": 12, "source": "gpu"})
        self.text[hw + "/power1_average"] = None
        self.text[hw + "/power1_input"] = "0"
        self.assertEqual(probe.vitals(False)["power"], {"w": 0, "source": "gpu"})
        self.text[hw + "/power1_input"] = None
        self.assertEqual(probe.vitals(False)["power"], {"w": 5, "source": "battery"})
        self.text[bat + "/power_now"] = None
        self.text[bat + "/current_now"] = "1000000"
        self.text[bat + "/voltage_now"] = "10000000"
        self.assertEqual(probe.vitals(False)["power"], {"w": 10, "source": "battery"})
        self.text[bat + "/status"] = "Charging"
        self.assertEqual(probe.vitals(False)["battery"]["charging"], True)
        self.assertIsNone(probe.vitals(False)["power"])

    def test_nvidia_cache_and_gateway_cadence_never_keep_address(self):
        self.linux()
        query = ("/usr/bin/nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader,nounits")
        self.responses[query] = "20, 100, 200, 50, 12.5"
        with patch.object(probe.shutil, "which", side_effect=lambda path: path):
            for n in range(62):
                self.now = 100 + n
                result = probe.vitals(False)
        self.assertEqual(result["gpu"], {"kind": "nvidia", "util_pct": 20, "vram_used": 100 * 2 ** 20, "vram_total": 200 * 2 ** 20})
        self.assertEqual(result["power"], {"w": 12.5, "source": "gpu"})
        self.assertEqual(result["temp"]["gpu_c"], 50)
        self.assertEqual([at for at, args in self.commands if Path(args[0]).name == "nvidia-smi"], list(range(100, 162, 10)))
        self.assertEqual([at for at, args in self.commands if Path(args[0]).name == "ping"], [100, 160])
        self.assertNotIn("10.23.45.1", repr(probe.VITALS_CACHE))
        self.responses[query] = "N/A, N/A, N/A, N/A, N/A"
        self.now = 170
        with patch.object(probe.shutil, "which", side_effect=lambda path: path):
            result = probe.vitals(False)
        self.assertEqual(result["gpu"], {"kind": "nvidia", "util_pct": None, "vram_used": None, "vram_total": None})
        self.assertIsNone(result["power"])

    def test_core_and_network_parsers_use_invented_files(self):
        with patch.object(probe, "open", return_value=io.StringIO("cpu0 10 0 20 60 10 0 0 0\n")):
            # Bypass the high-level patch, calling the original helper explicitly.
            ticks = self.original_ticks(False)
        self.assertEqual(ticks, [(30, 100)])
        text = "header\nheader\neth0: 100 0 0 0 0 0 0 0 200\ntun0: 999 0 0 0 0 0 0 0 999\nlo: 999 0 0 0 0 0 0 0 999\n"
        with patch.object(probe, "open", return_value=io.StringIO(text)):
            self.assertEqual(self.original_net(False), (100, 200))

    original_ticks = staticmethod(probe.core_ticks)
    original_net = staticmethod(probe.net_bytes)


class DarwinVitalsTests(VitalsCase):
    def setUp(self):
        super().setUp()
        self.sysctls = {
            "hw.memsize": struct.pack("=Q", 10000), "hw.cpufrequency": struct.pack("=Q", 2400000000),
            "vm.swapusage": struct.pack("=QQQII", 2000, 1500, 500, 4096, 0),
            "kern.memorystatus_vm_pressure_level": struct.pack("=I", 1),
            "kern.boottime": struct.pack("=qq", 1000, 0),
        }
        self.stack.enter_context(patch.object(probe, "_sysctl_raw", side_effect=lambda key: self.sysctls.get(key), create=True))
        self.stack.enter_context(patch.object(probe, "_darwin_stats", return_value=(10, 20, 30, 100), create=True))
        self.responses[("/usr/bin/pmset", "-g", "batt")] = "Now drawing from 'Battery Power'\n -InternalBattery-0 75%; discharging; 2:00 remaining"
        self.responses[("/sbin/route", "-n", "get", "default")] = "gateway: 10.23.45.2\ninterface: en0"
        self.responses[("/sbin/ping", "-c", "1", "-t", "1", "10.23.45.2")] = "time=2.5 ms"

    def test_darwin_fields_and_cached_subprocesses(self):
        first = probe.vitals(True)
        self.assertEqual(first["mem"], {"used": 6000, "total": 10000, "pressure": "normal", "swap_used": 500, "swap_total": 2000})
        self.assertEqual(first["cpu"]["mhz"], 2400)
        self.assertEqual(first["battery"], {"pct": 75, "charging": False})
        self.assertIsNone(first["power"])
        self.assertEqual(first["gw_ms"], 2.5)
        self.assertEqual(first["uptime_s"], 1000)
        self.assertEqual(first["temp"], {"cpu_c": None, "gpu_c": None, "fans_rpm": None})
        self.assertEqual(first["gpu"], {"kind": "none"})
        self.assertIsNone(first["disk"]["read_bps"])
        for n in range(1, 62):
            self.now = 100 + n
            probe.vitals(True)
        for command, expected in (("/usr/bin/pmset", [100, 130, 160]), ("/sbin/route", [100, 160]), ("/usr/bin/ping", [100, 160])):
            self.assertEqual([at for at, args in self.commands if Path(args[0]).name == Path(command).name], expected)
        self.assertNotIn("10.23.45.2", repr(probe.VITALS_CACHE))

    def test_darwin_unreadable_fields_and_pressure_and_battery_states(self):
        for level, expected in ((2, "warn"), (4, "critical"), (7, None)):
            self.sysctls["kern.memorystatus_vm_pressure_level"] = struct.pack("=I", level)
            self.assertEqual(probe.vitals(True)["mem"]["pressure"], expected)
        for status, charging in (("charging", True), ("charged", False), ("finishing charge", True)):
            self.now += 30
            self.responses[("/usr/bin/pmset", "-g", "batt")] = "50%; " + status + ";"
            self.assertEqual(probe.vitals(True)["battery"], {"pct": 50, "charging": charging})
        self.sysctls.clear()
        self.responses.clear()
        self.now += 60
        with patch.object(probe, "_darwin_stats", return_value=None):
            result = probe.vitals(True)
        self.assertTrue(all(value is None for value in result["mem"].values()))
        self.assertIsNone(result["cpu"]["mhz"])
        self.assertIsNone(result["battery"])
        self.assertIsNone(result["gw_ms"])
        self.assertIsNone(result["uptime_s"])

    def test_darwin_network_rates_use_cached_measurement_time(self):
        with patch.object(probe, "net_bytes", side_effect=[(100, 200), (300, 600), None]) as reader:
            self.assertIsNone(probe.vitals(True)["net"]["rx_bps"])
            self.now += 10
            self.assertEqual(probe.vitals(True)["net"], {"rx_bps": 20, "tx_bps": 40})
            self.now += 2
            self.assertEqual(probe.vitals(True)["net"], {"rx_bps": 20, "tx_bps": 40})
            self.now += 8
            self.assertIsNone(probe.vitals(True)["net"]["rx_bps"])
        self.assertEqual(reader.call_count, 3)
        self.assertTrue(all(call.args == (True,) and call.kwargs == {"timeout": 1} for call in reader.call_args_list))

    def test_battery_route_and_sysctl_malformed_values_are_gaps(self):
        self.responses[("/usr/bin/pmset", "-g", "batt")] = "999%; charging;"
        self.responses[("/sbin/route", "-n", "get", "default")] = "gateway: private-sentinel"
        self.sysctls = dict.fromkeys(self.sysctls, b"x")
        result = probe.vitals(True)
        self.assertIsNone(result["battery"])
        self.assertIsNone(result["gw_ms"])
        self.assertIsNone(result["mem"]["total"])
        self.assertFalse(any(Path(args[0]).name == "ping" for at, args in self.commands))

    def test_cheap_reader_cost_with_patched_inputs(self):
        start = time.perf_counter()
        for n in range(500):
            self.now = 100 + n * 2
            probe.vitals(True)
        per_tick = (time.perf_counter() - start) / 500
        print("MV1 Darwin patched reader: %.3f ms/tick (500 ticks)" % (per_tick * 1000))
        self.assertEqual(probe.core_ticks.call_count, 500)
        self.assertEqual(probe.net_bytes.call_count, 100)
        for command, interval in (("/usr/bin/pmset", 30), ("/sbin/route", 60), ("/usr/bin/ping", 60)):
            self.assertEqual([at for at, args in self.commands if Path(args[0]).name == Path(command).name], list(range(100, 1100, interval)))


class MachReaderTests(unittest.TestCase):
    def test_mach_memory_and_sysctl_use_ctypes_without_subprocess(self):
        import ctypes
        class Fn:
            def __init__(self, impl):
                self.impl = impl
            def __call__(self, *args):
                return self.impl(*args)
        def stats(host, flavor, info, count):
            self.assertEqual(flavor, 4)
            info[0], info[1], info[3], info[32] = 1, 2, 3, 4
            return 0
        def pages(host, value):
            self.assertIsInstance(value._obj, ctypes.c_size_t)
            self.assertEqual(lib.host_page_size.argtypes[1], ctypes.POINTER(ctypes.c_size_t))
            value._obj.value = 4096
            return 0
        def sysctl(name, out, size, new, length):
            if out is None:
                size._obj.value = 8
            else:
                ctypes.memmove(out, struct.pack("=Q", 123), 8)
            return 0
        from unittest.mock import Mock
        host_self = Mock(return_value=1)
        self.addCleanup(patch.stopall)
        patch.object(probe, "_MACH_HOST", None, create=True).start()
        lib = SimpleNamespace(mach_host_self=host_self, host_processor_info=Fn(lambda *args: 1), host_statistics64=Fn(stats), host_page_size=Fn(pages), sysctlbyname=Fn(sysctl))
        with patch.object(ctypes, "CDLL", return_value=lib), patch.object(probe, "sh", side_effect=AssertionError("no command")):
            self.assertEqual(probe._darwin_stats(), (2, 3, 4, 4096))
            self.assertEqual(probe._sysctl_raw("hw.memsize"), struct.pack("=Q", 123))
            self.assertEqual(probe._darwin_stats(), (2, 3, 4, 4096))
            self.assertEqual(probe.core_ticks(True), [])
            self.assertEqual(probe.core_ticks(True), [])
            host_self.assert_called_once_with()
        lib.host_statistics64 = Fn(lambda *args: 1)
        lib.sysctlbyname = Fn(lambda *args: -1)
        with patch.object(ctypes, "CDLL", return_value=lib):
            self.assertIsNone(probe._darwin_stats())
            self.assertIsNone(probe._sysctl_raw("hw.memsize"))


class HostileReaderTests(VitalsCase):
    def test_failed_cached_reader_records_attempt_and_recovers(self):
        from unittest.mock import Mock
        reader = Mock(side_effect=[ValueError("synthetic"), 7])
        state = {}
        for at in (0, 2, 8):
            self.assertIsNone(probe._vcached(state, "x", at, 10, reader))
        self.assertEqual(reader.call_count, 1)
        self.assertEqual(probe._vcached(state, "x", 10, 10, reader), 7)

    def test_number_text_is_capped_before_conversion(self):
        # A long, otherwise small valid value must still be rejected.
        self.assertIsNone(probe._vnum("0" * 5000 + "1"))
        self.text["sensor"] = "0" * 5000 + "1"
        self.assertIsNone(probe.read_num("sensor"))

    def test_hostile_nvidia_field_does_not_lose_siblings(self):
        query = ("/usr/bin/nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader,nounits")
        self.responses[query] = "20, 1e305, 200, 50, 12.5"
        with patch.object(probe.shutil, "which", side_effect=lambda path: path):
            gpu, temp, power = probe._vnvidia()
        self.assertIsNone(gpu["vram_used"])
        self.assertEqual((gpu["util_pct"], gpu["vram_total"], temp, power["w"]), (20, 200 * 2**20, 50, 12.5))

    def test_huge_cpu_mhz_does_not_raise(self):
        self.linux()
        self.text["/proc/cpuinfo"] = "cpu MHz : 1e308\ncpu MHz : 1e308"
        result = probe.vitals(False)
        self.assertEqual(result["mem"]["total"], 1000 * 1024)

    def test_long_pmset_percentage_is_a_gap(self):
        self.responses[("/usr/bin/pmset", "-g", "batt")] = "9" * 5000 + "%; charging;"
        self.assertIsNone(probe._vdarwin_battery())

    def test_shared_sh_replaces_bad_bytes_and_caps_output(self):
        # A real child at the process boundary: decoding policy and the byte cap are part of sh.
        def child(code):
            return [sys.executable, "-I", "-c", code]
        bad = child("import sys; sys.stdout.buffer.write(b'a\\xffb')")
        self.assertEqual(self.original_sh(bad, timeout=5), "a\ufffdb")
        self.assertEqual(self.original_sh(child("print('ok'); raise SystemExit(3)"), timeout=5), "")
        self.assertEqual(self.original_sh(child("print('ok'); raise SystemExit(3)"), timeout=5, partial=True), "ok\n")
        endless = child("import sys\nwhile True:\n    sys.stdout.write('x' * 65536)\n    sys.stdout.flush()")
        with patch.object(probe, "SH_MAX_BYTES", 100000, create=True), patch.object(probe.time, "monotonic", REAL_CLOCK):
            began = REAL_CLOCK()
            self.assertEqual(self.original_sh(endless, timeout=15, partial=True), "")
            self.assertLess(REAL_CLOCK() - began, 8)
            exact = child("import sys; sys.stdout.write('x' * 100000)")
            self.assertEqual(self.original_sh(exact, timeout=5), "x" * 100000)
            over = child("import sys; sys.stdout.write('x' * 100001)")
            self.assertEqual(self.original_sh(over, timeout=5), "")

    def test_shared_sh_times_out_and_kills_the_child(self):
        # The pid of the child sh starts is watched until it is gone.
        pids = []
        real_popen = probe.subprocess.Popen

        def spy(*args, **kwargs):
            process = real_popen(*args, **kwargs)
            pids.append(process.pid)
            return process
        began = REAL_CLOCK()
        with patch.object(probe.subprocess, "Popen", side_effect=spy), patch.object(probe.time, "monotonic", REAL_CLOCK):
            self.assertEqual(self.original_sh([sys.executable, "-I", "-c", "import time; time.sleep(8)"], timeout=1), "")
        self.assertLess(REAL_CLOCK() - began, 4)
        for _ in range(20):
            try:
                probe.os.kill(pids[0], 0)
            except ProcessLookupError:
                return
            time.sleep(0.05)
        probe.os.kill(pids[0], 9)
        self.fail("the child is still running")

    def test_shared_sh_deadline_holds_while_output_keeps_coming(self):
        slow = [sys.executable, "-I", "-c", "import sys, time\nfor _ in range(15):\n    sys.stdout.write('x'); sys.stdout.flush(); time.sleep(0.2)"]
        began = REAL_CLOCK()
        with patch.object(probe.time, "monotonic", REAL_CLOCK):
            self.assertEqual(self.original_sh(slow, timeout=1, partial=True), "")
        self.assertLess(REAL_CLOCK() - began, 2)

    def test_shared_sh_deadline_holds_when_the_child_closes_stdout_and_keeps_running(self):
        # EOF arrives at once, so only the wait after the read loop enforces the deadline.
        quiet = [sys.executable, "-I", "-c", "import os, time; print('x', flush=True); os.close(1); time.sleep(6)"]
        began = REAL_CLOCK()
        with patch.object(probe.time, "monotonic", REAL_CLOCK):
            self.assertEqual(self.original_sh(quiet, timeout=1, partial=True), "")
        self.assertLess(REAL_CLOCK() - began, 3)

    def test_shared_sh_discards_the_tool_standard_error(self):
        noisy = [sys.executable, "-I", "-c", "import sys; sys.stderr.write('tool-warning'); print('ok')"]
        with tempfile.TemporaryDirectory() as folder, open(Path(folder) / "sink", "w+b") as sink:
            saved = os.dup(2)
            try:
                os.dup2(sink.fileno(), 2)
                result = self.original_sh(noisy, timeout=5)
            finally:
                os.dup2(saved, 2)
                os.close(saved)
            sink.seek(0)
            self.assertEqual(sink.read(), b"")
        self.assertEqual(result, "ok\n")

    def test_file_readers_replace_bad_bytes_and_bound_integer_tokens(self):
        def opened(path, **kwargs):
            self.assertEqual(kwargs.get("errors"), "replace")
            return io.StringIO("bad\ufffd")
        with patch.object(probe, "open", side_effect=opened):
            self.assertEqual(self.original_text("synthetic"), "bad\ufffd")
        with patch.object(probe, "open", return_value=io.StringIO("cpu0 " + "9" * 5000 + " 0 0 1 0 0 0 0\n")):
            self.assertEqual(self.original_ticks(False), [])
        with patch.object(probe, "open", return_value=io.StringIO("header\nheader\neth0: " + "9" * 5000 + " 0 0 0 0 0 0 0 20\n")):
            self.assertIsNone(self.original_net(False))

    original_sh = staticmethod(probe.sh)
    original_text = staticmethod(probe.read_text)
    original_ticks = staticmethod(probe.core_ticks)
    original_net = staticmethod(probe.net_bytes)


class BoundsTests(VitalsCase):
    def test_probe_clips_each_field_before_emission(self):
        self.linux()
        self.text["/proc/cpuinfo"] = "cpu MHz : 20001"
        self.text["/proc/uptime"] = "3155760001 0"
        memory = {"total": 2**60 + 1, "used": 100, "swap_total": 2**60 + 1, "swap_used": 2**60 + 1, "pressure": "normal"}
        sensors = ({"cpu_c": -51, "gpu_c": 151, "fans_rpm": [30001]},
                   {"kind": "amd", "util_pct": 101, "vram_used": 2**60 + 1, "vram_total": 2**60 + 1},
                   {"w": 5001, "source": "gpu"})
        with patch.object(probe, "_vlinux_memory", return_value=memory), patch.object(probe, "_vlinux_sensors", return_value=sensors), patch.object(probe, "_vgateway", return_value=60001), patch.object(probe.shutil, "disk_usage", return_value=SimpleNamespace(total=2**60 + 1, free=0)), patch.object(probe.os, "getloadavg", return_value=(0, 10001, 1)):
            result = probe.vitals(False)
        self.assertIsNone(result["cpu"]["mhz"])
        self.assertEqual(result["mem"], {"total": None, "used": 100, "swap_total": None, "swap_used": None, "pressure": "normal"})
        self.assertEqual(result["temp"], {"cpu_c": None, "gpu_c": None, "fans_rpm": None})
        self.assertEqual(result["gpu"], {"kind": "amd", "util_pct": None, "vram_used": None, "vram_total": None})
        self.assertEqual(result["power"], {"w": None, "source": "gpu"})
        for key in ("gw_ms", "uptime_s", "load"):
            self.assertIsNone(result[key])
        self.assertIsNone(result["disk"]["total"])
        self.assertIsNone(result["disk"]["used"])

    def test_rates_require_half_second_and_bound_each_direction(self):
        for dt in (1e-300, 1e-9, 0.49):
            with self.subTest(dt=dt):
                state = {}
                probe._vrates(state, "net", 0, (0, 0))
                self.assertEqual(probe._vrates(state, "net", dt, (1000, 1000)), (None, None))
        state = {}
        probe._vrates(state, "net", 0, (0, 0))
        self.assertEqual(probe._vrates(state, "net", 0.5, (100, 200)), (200, 400))
        self.assertEqual(probe._vrates(state, "net", 1.5, (2**61, 300)), (None, 100))


class BatterySafetyTests(VitalsCase):
    def test_discharge_operands_are_checked_before_multiplication(self):
        bat = "/sys/class/power_supply/BAT0"
        self.paths["/sys/class/power_supply/*"] = [bat]
        self.text.update({bat + "/type": "Battery", bat + "/status": "Discharging"})
        for current, voltage, want in (("-2000000", "-10000000", None), ("-2000000", "10000000", None), ("2000000", "-10000000", None), ("nan", "10000000", None), ("2000000", "inf", None), ("0", "10000000", 0), ("2000000", "10000000", 20)):
            with self.subTest(current=current, voltage=voltage):
                self.text.update({bat + "/current_now": current, bat + "/voltage_now": voltage})
                battery, power = probe._vlinux_battery()
                self.assertEqual(power, None if want is None else {"w": want, "source": "battery"})

    def test_pmset_percentage_is_standalone_unsigned_integer(self):
        for token in ("-50", "+50", "1.50", "abc50", "150", "9" * 5000):
            with self.subTest(token=token[:10]):
                self.responses[("/usr/bin/pmset", "-g", "batt")] = token + "%; charging;"
                self.assertIsNone(probe._vdarwin_battery())
        for token in ("0", "50", "100"):
            self.responses[("/usr/bin/pmset", "-g", "batt")] = "Battery " + token + "%; charging;"
            self.assertEqual(probe._vdarwin_battery(), {"pct": int(token), "charging": True})


class FieldGapTests(VitalsCase):
    def test_bad_disk_fields_preserve_valid_total_and_other_readers(self):
        self.linux()
        for free in (200, -1, float("nan"), "broken", None):
            with self.subTest(free=free), patch.object(probe.shutil, "disk_usage", return_value=SimpleNamespace(total=100, free=free)):
                result = probe.vitals(False)
                self.assertEqual(result["disk"]["total"], 100)
                self.assertIsNone(result["disk"]["used"])
                self.assertEqual(result["mem"]["total"], 1000 * 1024)

    def test_load_and_meminfo_bad_fields_are_gaps(self):
        self.linux()
        for load in ((-0.1, 0.2, 0.3), (float("nan"), 0.2, 0.3), None):
            with self.subTest(load=load), patch.object(probe.os, "getloadavg", return_value=load):
                result = probe.vitals(False)
                self.assertIsNone(result["load"])
                self.assertEqual(result["disk"]["total"], 10000)
        self.text["/proc/meminfo"] = "MemTotal: 1e308 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB"
        result = probe.vitals(False)
        self.assertIsNone(result["mem"]["total"])
        self.assertIsNone(result["mem"]["used"])
        self.assertEqual(result["mem"]["swap_used"], 50 * 1024)


class CommandSafetyTests(VitalsCase):
    def setUp(self):
        super().setUp()
        self.stack.enter_context(patch.object(probe, "_vdarwin_memory", return_value=({}, None, None)))

    original_net = staticmethod(probe.net_bytes)

    def test_commands_use_fixed_absolute_paths_and_one_second_timeouts(self):
        calls = []
        def command(args, **kwargs):
            calls.append((args, kwargs))
            return "gateway: 10.23.45.2" if args[-1] == "default" else ""
        with patch.object(probe, "sh", side_effect=command), patch.object(probe.shutil, "which", side_effect=lambda path: path):
            probe._vdarwin_battery()
            probe._vnvidia()
            probe._vgateway(True)
            self.linux()
            probe._vgateway(False)
            self.original_net(True, timeout=1)
        self.assertEqual([args[0] for args, kwargs in calls], ["/usr/bin/pmset", "/usr/bin/nvidia-smi", "/sbin/route", "/sbin/ping", "/usr/bin/ping", "/usr/sbin/netstat"])
        self.assertTrue(all(kwargs == {"timeout": 1} for args, kwargs in calls))
        self.assertEqual(calls[3][0], ["/sbin/ping", "-c", "1", "-t", "1", "10.23.45.2"])
        self.assertEqual(calls[4][0], ["/usr/bin/ping", "-c", "1", "-W", "1", "10.23.45.1"])

    def test_linux_binary_resolution_is_cached_including_absence(self):
        self.linux()
        for n in range(20):
            self.now = 100 + n * 2
            probe.vitals(False)
        lookups = [call.args[0] for call in probe.shutil.which.call_args_list]
        self.assertEqual(lookups.count("/usr/bin/nvidia-smi"), 1)
        self.assertEqual(lookups.count("/usr/bin/ping"), 1)
        self.assertTrue(all(value.startswith("/") for value in lookups))
        self.assertNotIn("nvidia-smi", lookups)

    def test_tick_shares_one_second_budget_even_when_all_commands_are_due(self):
        self.linux()
        calls = []
        def slow(args, **kwargs):
            calls.append((args, kwargs))
            self.now += kwargs["timeout"]
            return ""
        for darwin in (True, False):
            with self.subTest(darwin=darwin):
                probe.VITALS_CACHE.clear()
                calls.clear()
                start = self.now
                with patch.object(probe, "sh", side_effect=slow), patch.object(probe, "net_bytes", side_effect=lambda os, **kw: self.original_net(os, **kw) if os else (0, 0)), patch.object(probe.shutil, "which", side_effect=lambda path: path):
                    result = probe.vitals(darwin)
                self.assertLessEqual(self.now - start, 1.001)
                self.assertEqual(len(calls), 1)
                self.assertEqual(result["disk"]["total"], 10000)
                self.assertIsNone(result["gw_ms"])

    def test_partial_command_budget_is_passed_to_the_next_command(self):
        calls = []
        def slow(args, **kwargs):
            calls.append((args, kwargs))
            self.now += min(0.6, kwargs["timeout"])
            return ""
        with patch.object(probe, "sh", side_effect=slow), patch.object(probe, "net_bytes", side_effect=lambda os, **kw: self.original_net(os, **kw)):
            probe.vitals(True)
        self.assertEqual(len(calls), 2)
        self.assertAlmostEqual(calls[0][1]["timeout"], 1)
        self.assertAlmostEqual(calls[1][1]["timeout"], 0.4)
        self.assertAlmostEqual(self.now, 101)


class DeltaControlTests(VitalsCase):
    def test_consecutive_network_reset_gaps_both_directions_and_rebaselines(self):
        state = {}
        probe._vrates(state, "net", 100, (1000, 2000))
        self.assertEqual(probe._vrates(state, "net", 102, (1, 2400)), (None, None))
        self.assertEqual(probe._vrates(state, "net", 104, (201, 2800)), (100, 200))

    def test_backward_and_equal_clock_are_gaps_then_recover(self):
        for at in (99, 100):
            state = {}
            probe._vrates(state, "net", 100, (100, 200))
            self.assertEqual(probe._vrates(state, "net", at, (200, 400)), (None, None))
            self.assertEqual(probe._vrates(state, "net", at + 2, (400, 800)), (100, 200))

    def test_consecutive_cpu_reset_or_impossible_busy_delta_gaps_all_cpu(self):
        self.linux()
        for ticks in ([(1, 200), (70, 200)], [(150, 200), (70, 200)]):
            with self.subTest(ticks=ticks):
                probe.VITALS_CACHE.clear()
                with patch.object(probe, "core_ticks", return_value=[(20, 100), (30, 100)]):
                    probe.vitals(False)
                self.now += 2
                with patch.object(probe, "core_ticks", return_value=ticks):
                    cpu = probe.vitals(False)["cpu"]
                self.assertIsNone(cpu["pct"])
                self.assertIsNone(cpu["cores"])

    def test_probe_limits_cores_to_256_before_aggregation(self):
        self.linux()
        with patch.object(probe, "core_ticks", return_value=[(20, 100)] * 256 + [(99, 100)]):
            probe.vitals(False)
        self.now += 2
        with patch.object(probe, "core_ticks", return_value=[(70, 200)] * 256 + [(99, 200)]):
            cpu = probe.vitals(False)["cpu"]
        self.assertEqual(cpu["pct"], 50)
        self.assertEqual(cpu["cores"], [50] * 256)

    def test_partial_psi_is_unknown(self):
        self.linux()
        for text in ("some avg10=20", "full avg10=10", "some avg10=20\nfull avg10=broken"):
            self.text["/proc/pressure/memory"] = text
            self.assertIsNone(probe.vitals(False)["mem"]["pressure"])

    def test_caches_are_isolated_per_os_in_both_orders(self):
        self.linux()
        for first, second in ((False, True), (True, False)):
            with self.subTest(first=first):
                probe.VITALS_CACHE.clear()
                with patch.object(probe, "_vdarwin_memory", return_value=({}, None, None)), patch.object(probe, "core_ticks", return_value=[(20, 100)]):
                    probe.vitals(first)
                self.now += 2
                with patch.object(probe, "_vdarwin_memory", return_value=({}, None, None)), patch.object(probe, "core_ticks", return_value=[(70, 200)]):
                    result = probe.vitals(second)
                self.assertIsNone(result["cpu"]["pct"])
                self.assertEqual(result["net"], {"rx_bps": None, "tx_bps": None})


class CompatibilityTests(unittest.TestCase):
    def test_integer_validation_does_not_require_new_int_methods(self):
        class OldInteger(int):
            def is_integer(self):
                raise AttributeError("not available on Python 3.9 int")
        with patch.object(probe, "int", OldInteger, create=True):
            self.assertEqual(probe._vnum(OldInteger(123), integer=True), 123)


class NumericEdgeTests(VitalsCase):
    def test_integer_text_keeps_precision_at_the_byte_ceiling(self):
        self.assertEqual(probe._vnum(str(2**60 + 1), integer=True), 2**60 + 1)
        self.linux()
        card = "/sys/class/drm/card0"
        self.paths["/sys/class/drm/card[0-9]"] = [card]
        self.text.update({card + "/device/vendor": "0x1002", card + "/device/mem_info_vram_used": str(2**60 + 1), card + "/device/mem_info_vram_total": str(2**60)})
        gpu = probe.vitals(False)["gpu"]
        self.assertIsNone(gpu["vram_used"])
        self.assertEqual(gpu["vram_total"], 2**60)

    def test_negative_network_counter_is_a_gap_before_summing(self):
        text = "header\nheader\neth0: -100 0 0 0 0 0 0 0 200\neth1: 1000 0 0 0 0 0 0 0 1000\n"
        with patch.object(probe, "open", return_value=io.StringIO(text)):
            self.assertIsNone(self.original_net(False))
        self.responses[("/usr/sbin/netstat", "-ibn")] = "header\nen0 1500 <Link#1> x x -100 x x 200 x\nen1 1500 <Link#2> x x 1000 x x 1000 x"
        self.assertIsNone(self.original_net(True, timeout=1))

    original_net = staticmethod(probe.net_bytes)
