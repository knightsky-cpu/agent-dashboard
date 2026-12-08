"""MV1 invented OS readings; every I/O boundary is patched."""
from contextlib import ExitStack
import io
import struct
from pathlib import Path
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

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
        self.stack.enter_context(patch.object(probe.shutil, "which", return_value=None))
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
            "/proc/net/route": "Iface Destination Gateway Flags\neth0 00000000 017100CB 0003",
        })
        self.responses[("ping", "-c", "1", "-W", "1", "203.0.113.1")] = "64 bytes: time=1.25 ms"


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
        self.assertEqual(len([args for at, args in self.commands if args[0] == "ping"]), 1)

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
        self.assertEqual([at for at, args in self.commands if args[0] == "ping"], list(range(100, 1100, 60)))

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
        query = ("nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader,nounits")
        self.responses[query] = "20, 100, 200, 50, 12.5"
        with patch.object(probe.shutil, "which", return_value="nvidia-smi"):
            for n in range(62):
                self.now = 100 + n
                result = probe.vitals(False)
        self.assertEqual(result["gpu"], {"kind": "nvidia", "util_pct": 20, "vram_used": 100 * 2 ** 20, "vram_total": 200 * 2 ** 20})
        self.assertEqual(result["power"], {"w": 12.5, "source": "gpu"})
        self.assertEqual(result["temp"]["gpu_c"], 50)
        self.assertEqual([at for at, args in self.commands if args[0] == "nvidia-smi"], list(range(100, 162, 10)))
        self.assertEqual([at for at, args in self.commands if args[0] == "ping"], [100, 160])
        self.assertNotIn("203.0.113.1", repr(probe.VITALS_CACHE))
        self.responses[query] = "N/A, N/A, N/A, N/A, N/A"
        self.now = 170
        with patch.object(probe.shutil, "which", return_value="nvidia-smi"):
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
        self.responses[("pmset", "-g", "batt")] = "Now drawing from 'Battery Power'\n -InternalBattery-0 75%; discharging; 2:00 remaining"
        self.responses[("route", "-n", "get", "default")] = "gateway: 198.51.100.1\ninterface: en0"
        self.responses[("ping", "-c", "1", "-W", "1", "198.51.100.1")] = "time=2.5 ms"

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
        for command, expected in (("pmset", [100, 130, 160]), ("route", [100, 160]), ("ping", [100, 160])):
            self.assertEqual([at for at, args in self.commands if args[0] == command], expected)
        self.assertNotIn("198.51.100.1", repr(probe.VITALS_CACHE))

    def test_darwin_unreadable_fields_and_pressure_and_battery_states(self):
        for level, expected in ((2, "warn"), (4, "critical"), (7, None)):
            self.sysctls["kern.memorystatus_vm_pressure_level"] = struct.pack("=I", level)
            self.assertEqual(probe.vitals(True)["mem"]["pressure"], expected)
        for status, charging in (("charging", True), ("charged", False), ("finishing charge", True)):
            self.now += 30
            self.responses[("pmset", "-g", "batt")] = "50%; " + status + ";"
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
        self.responses[("pmset", "-g", "batt")] = "999%; charging;"
        self.responses[("route", "-n", "get", "default")] = "gateway: private-sentinel"
        self.sysctls = dict.fromkeys(self.sysctls, b"x")
        result = probe.vitals(True)
        self.assertIsNone(result["battery"])
        self.assertIsNone(result["gw_ms"])
        self.assertIsNone(result["mem"]["total"])
        self.assertFalse(any(args[0] == "ping" for at, args in self.commands))

    def test_cheap_reader_cost_with_patched_inputs(self):
        start = time.perf_counter()
        for n in range(500):
            self.now = 100 + n * 2
            probe.vitals(True)
        per_tick = (time.perf_counter() - start) / 500
        print("MV1 Darwin patched reader: %.3f ms/tick (500 ticks)" % (per_tick * 1000))
        self.assertEqual(probe.core_ticks.call_count, 500)
        self.assertEqual(probe.net_bytes.call_count, 100)
        for command, interval in (("pmset", 30), ("route", 60), ("ping", 60)):
            self.assertEqual([at for at, args in self.commands if args[0] == command], list(range(100, 1100, interval)))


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
            value._obj.value = 4096
            return 0
        def sysctl(name, out, size, new, length):
            if out is None:
                size._obj.value = 8
            else:
                ctypes.memmove(out, struct.pack("=Q", 123), 8)
            return 0
        lib = SimpleNamespace(mach_host_self=Fn(lambda: 1), host_statistics64=Fn(stats), host_page_size=Fn(pages), sysctlbyname=Fn(sysctl))
        with patch.object(ctypes, "CDLL", return_value=lib), patch.object(probe, "sh", side_effect=AssertionError("no command")):
            self.assertEqual(probe._darwin_stats(), (2, 3, 4, 4096))
            self.assertEqual(probe._sysctl_raw("hw.memsize"), struct.pack("=Q", 123))
        lib.host_statistics64 = Fn(lambda *args: 1)
        lib.sysctlbyname = Fn(lambda *args: -1)
        with patch.object(ctypes, "CDLL", return_value=lib):
            self.assertIsNone(probe._darwin_stats())
            self.assertIsNone(probe._sysctl_raw("hw.memsize"))
