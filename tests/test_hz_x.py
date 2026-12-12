"""HZ lane X, batch 1: cross-lane hardening tests (hub vitals, hand-off parent, probe labels, tailnet)."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import importlib.util
import subprocess
import hub_store
from tests.registry_isolation import isolated_registry
from tests.test_account_info import load
from tests import test_hub_store as chain_base
from tests.test_hub_chains import ChainCase, BASE as BASE_X, WORK as WORK_X, MORE as MORE_X
from tests.test_probe_worktrees import load_probe


@isolated_registry
class DiskVitalsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = hub_store.Store(Path(self.temp.name) / "state" / "hub.sqlite")
        self.addCleanup(lambda: self.store.db.close())

    def ingest(self, data, seq):
        header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1", first_seq=1,
                      last_seq=seq, now=1000 + seq)
        event = dict(v=1, kind="host.vitals", host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                     host_seq=seq, ts=1000 + seq, mono=seq, provenance="observed",
                     source={"adapter": "sampler", "version": "1"}, data=data)
        return self.store.ingest("alpha", header, [json.dumps(event)], seq - 1, 1000 + seq)

    def test_disk_used_above_total_is_refused_and_equal_or_partial_is_kept(self):
        # PG6-F3: used > total is a corrupt reading; used == total, a lone field and a zero total pass the old rules.
        with self.assertRaises(ValueError):
            hub_store._data("host.vitals", {"disk": {"used": 41, "total": 40}}, "sampler")
        self.assertEqual(self.ingest({"disk": {"used": 41, "total": 40}}, 1)[:2], (0, 1))
        for seq, disk in enumerate(({"used": 40, "total": 40}, {"used": 99}, {"total": 5},
                                    {"used": None, "total": 40}, {"used": 0, "total": 0}), 2):
            with self.subTest(disk=disk):
                self.assertEqual(self.ingest({"disk": disk}, seq)[:2], (1, 0))

    def test_gpu_util_pct_is_an_integer_from_zero_to_one_hundred_and_never_a_bool(self):
        # HV-196F2-F5: True is an int in Python, so only the exact-type check keeps it out.
        for value in (0, 1, 50, 100):
            with self.subTest(ok=value):
                self.assertEqual(hub_store._data("host.vitals", {"gpu": {"util_pct": value}}, "sampler"),
                                 {"gpu": {"util_pct": value}})
        for value in (True, False, -1, 101, 50.5, "50", [50], float("nan")):
            with self.subTest(bad=value), self.assertRaises(ValueError):
                hub_store._data("host.vitals", {"gpu": {"util_pct": value}}, "sampler")
        self.assertEqual(self.ingest({"gpu": {"util_pct": True}}, 1)[:2], (0, 1))
        self.assertEqual(self.ingest({"gpu": {"util_pct": 100}}, 2)[:2], (1, 0))


ROOT = Path(__file__).resolve().parents[1]
LSTART = b'Mon Dec  7 09:00:00 2026'


class HandoffParentDigitTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('synthetic_handoff_x', ROOT / 'skill/scripts/lab_handoff.py')
        self.command = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.command)

    def parent(self, text):
        done = subprocess.CompletedProcess(['ps'], 0, text.encode('utf-8'))
        with mock.patch.object(self.command.subprocess, 'run', return_value=done):
            return self.command._parent(12, self.command.time.monotonic() + 1)

    def test_non_ascii_digit_parent_pid_is_refused(self):
        # LG3-211-F6: int() accepts Arabic-Indic digits, so isdecimal alone let "\u0664" become pid 4.
        self.assertEqual(self.parent('  4 ' + LSTART.decode() + ' codex\n')[:2], (4, 'codex'))
        for text in ('\u0664', '4\u0664', '\uff14', '-1', '+4'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                self.parent('  ' + text + ' ' + LSTART.decode() + ' codex\n')


@isolated_registry
class LabelUserNameWordTests(unittest.TestCase):
    """AUDIT-4: the fallback probe and the collector refuse a user name as a word, in any case."""

    def modules(self):
        return (load_probe(), load("collector"))

    def test_user_name_as_a_word_in_any_case_falls_back_to_the_tool(self):
        for module in self.modules():
            with self.subTest(module=module.__name__), mock.patch.object(module, "USER_NAMES", {"fixture-user"}, create=True):
                for label in ("fixture-user lane", "lane fixture-user", "Fixture-User", "FIXTURE-USER lane",
                              "lane-fixture-user", "a fixture-user:b"):
                    self.assertEqual(module._label(label, "codex"), "codex", label)

    def test_a_longer_word_or_other_text_keeps_the_label(self):
        for module in self.modules():
            with self.subTest(module=module.__name__), mock.patch.object(module, "USER_NAMES", {"fixture-user"}, create=True):
                for label in ("lane-1", "fixture-users", "myfixture-user", "fixture-user_x", "fixture"):
                    self.assertEqual(module._label(label, "codex"), label, label)

    def test_an_empty_user_name_never_matches_everything(self):
        for module in self.modules():
            with self.subTest(module=module.__name__), mock.patch.object(module, "USER_NAMES", {"", "fixture-user"}, create=True):
                self.assertEqual(module._label("lane-1", "codex"), "lane-1")
                self.assertEqual(module._label("fixture-user lane", "codex"), "codex")

    def test_probe_user_name_rule_matches_the_collector_on_hidden_and_folded_forms(self):
        probe, collector = self.modules()
        names = {"fixture-user", "kullan\u0131c\u0131", "strasse", "istanbul", ""}
        cases = ("fix\u200bture-user", "FIXTURE-USER", "\uff26ixture-user", "KULLANICI lane",
                 "kullanici", "kullan\u0131c\u0131 x", "lane-1", "fixture-users", "STRA\u00dfE", "a--b", "\u0130STANBUL")
        for module, safe in ((probe, probe._user_name_free), (collector, collector._private_string_safe)):
            with mock.patch.object(module, "USER_NAMES", names, create=True):
                self.assertEqual([safe(text) for text in cases],
                                 [False, False, False, False, False, False, True, True, False, True, False],
                                 module.__name__)


@isolated_registry
class InferredCloserTests(unittest.TestCase):
    """AI1-F2: the snapshot's closer queries match the page, which accepts observed closers only."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = hub_store.Store(Path(self.temp.name) / "hub.sqlite")
        self.addCleanup(self.store.db.close)
        self.seq = 0

    def add(self, kind, provenance="observed", **data):
        self.seq += 1
        base = dict(harness="claude", session_id="session-1", hook_pid=101)
        base.update(data)
        if kind == "session.end":
            base["pid"] = 101
        if kind.startswith("subagent."):
            base.update(agent_type="builder")
        event = dict(v=1, kind=kind, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                     host_seq=self.seq, ts=99990 + self.seq, mono=1, provenance=provenance,
                     source=dict(adapter="collector", version="1"), data=hub_store._data(kind, base, "collector"))
        self.store._insert(event, 100000)
        return self.store.id_range()[1]

    def closers(self):
        return {c["wait_id"]: c["closer_id"] for c in self.store.snapshot(100000, 5)["attention_closers"]}

    def test_inferred_session_end_does_not_close_a_wait_but_observed_does(self):
        wait = self.add("approval.wait", agent_id="agent-1")
        self.add("session.end", provenance="inferred")
        self.assertEqual(self.closers(), {})
        observed = self.add("session.end")
        self.assertEqual(self.closers(), {wait: observed})

    def test_inferred_actor_closer_is_ignored_and_the_observed_one_is_chosen(self):
        wait = self.add("approval.wait", agent_id="agent-1")
        self.add("tool.start", provenance="inferred", agent_id="agent-1", tool_name="Read", tool_use_id="u1")
        self.assertEqual(self.closers(), {})
        observed = self.add("tool.end", agent_id="agent-1", tool_name="Read", tool_use_id="u1", ok=True)
        self.add("tool.start", provenance="inferred", agent_id="agent-1", tool_name="Read", tool_use_id="u2")
        self.assertEqual(self.closers(), {wait: observed})

    def test_inferred_child_lifecycle_does_not_close_the_parent_root_wait(self):
        wait = self.add("approval.wait")
        self.add("subagent.start", provenance="inferred", agent_id="child-1")
        self.assertEqual(self.closers(), {})
        observed = self.add("subagent.start", agent_id="child-2")
        self.assertEqual(self.closers(), {wait: observed})


@isolated_registry
class SameLaneNameChainTests(ChainCase):
    """BC2-N2: two branches that reduce to one lane name stay two chains."""

    def setUp(self):
        chain_base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_branches_with_one_lane_name_and_distinct_heads_are_distinct_chains(self):
        self.report("alpha", self.tree(branch="mn/lane-1", code=WORK_X, active=True, name="one"),
                    self.tree(branch="zz/lane-1", code=MORE_X, active=True, name="two"))
        links = self.links()
        self.assertEqual(links, [("alpha", "alpha", "build-lane-1")] * 2)
        chains = [e["data"]["chain"] for e in self.hub.snapshot(100, 3)["handoffs"]]
        self.assertEqual(len(set(chains)), 2)
        self.assertEqual(sorted(key.split("\n")[1] for key in self.states()), ["mn/lane-1", "zz/lane-1"])
        # One of them reaches the trunk: only its chain merges, and the other stays a build.
        self.report("alpha", self.tree(branch="mn/lane-1", code=WORK_X, work="in", active=True, name="one"),
                    self.tree(branch="zz/lane-1", code=MORE_X, active=True, name="two"), trunk=(BASE_X, WORK_X))
        merge = [e["data"] for e in self.hub.snapshot(100, 3)["handoffs"] if e["data"]["label"] == "merge-lane-1"]
        self.assertEqual(len(merge), 1)
        self.assertIn(merge[0]["chain"], chains)


@isolated_registry
class OpenChainSnapshotTests(ChainCase):
    """BC1-R4: a chain that is still open is served by /snapshot however old its links are."""

    def setUp(self):
        chain_base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_an_open_chain_with_links_older_than_a_day_is_in_the_snapshot(self):
        later = 100 + 25 * 3600
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(active=True), now=later)  # the lane is still reported: the chain stays open
        self.assertEqual(self.links(now=later), [("alpha", "alpha", "build-lane-1")])

    def test_links_of_other_chains_and_of_merged_chains_keep_the_one_day_window(self):
        later = 100 + 25 * 3600
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(active=True, work="in"), trunk=(WORK_X, BASE_X), now=200)
        self.assertEqual([x[2] for x in self.links(now=200)], ["build-lane-1", "merge-lane-1"])
        self.report("alpha", self.tree(active=True, work="in"), trunk=(WORK_X, BASE_X), now=later)
        self.assertEqual(self.links(now=later), [])
        # an old link no chain owns (observed, or a chain that ended) is not pulled in
        self.report("beta", self.tree(branch="zz/lane-2", code=MORE_X, active=True), now=later)
        self.assertEqual(self.links(now=later), [("beta", "beta", "build-lane-2")])

    def test_the_window_for_open_chains_ends_after_a_week(self):
        self.report("alpha", self.tree(active=True))
        for day in range(1, 9):
            self.report("alpha", self.tree(active=True), now=100 + day * 86400 - 10)
        self.assertEqual(self.links(now=100 + 6 * 86400), [("alpha", "alpha", "build-lane-1")])
        self.assertEqual(self.links(now=100 + 8 * 86400 - 10), [])

    def test_the_open_chain_window_edge_is_seven_days(self):
        # just inside a week is served; just past a week is not (kills a 6-day or 8-day bound)
        self.report("alpha", self.tree(active=True))
        for day in range(1, 9):
            self.report("alpha", self.tree(active=True), now=100 + day * 86400 - 10)
        self.assertEqual(self.links(now=100 + 7 * 86400 - 60), [("alpha", "alpha", "build-lane-1")])
        self.assertEqual(self.links(now=100 + 7 * 86400 + 60), [])


class _Spool:
    def __init__(self):
        self.state = {"claude": {}}
        self.events = []

    def emit(self, kind, data, now, mono, **kwargs):
        self.events.append((kind, data["pid"] if "pid" in data else None))

    def save_state(self):
        pass


@isolated_registry
class DeadRegisterFileTests(unittest.TestCase):
    """SP4-N2: a register file whose process is dead is not looked up again on every poll."""

    def setUp(self):
        self.collector = load("collector")
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        self.now = 100.0
        self.alive = set()
        self.calls = []
        self.spool = _Spool()
        self.register = self.collector.ClaudeRegister(self.dir, mono=lambda: self.now, start_key=self.start_key)

    def start_key(self, pid):
        self.calls.append(pid)
        return "key-%s" % pid if pid in self.alive else None

    def write(self, pid=4102, session="synthetic-a", status="idle", stamp=1000, name=4102):
        path = self.dir / ("%s.json" % name)
        path.write_text(json.dumps(dict(pid=pid, sessionId=session, procStart="start-a", status=status)))
        os.utime(path, ns=(stamp * 10**9, stamp * 10**9))
        return path

    def poll(self, advance=1.0):
        self.now += advance
        self.register.poll(self.spool, 1000.0)

    def test_a_dead_register_file_costs_one_lookup_over_repeated_polls(self):
        self.write()
        for _ in range(8):
            self.poll()
        self.assertEqual(self.calls, [4102])
        self.assertEqual(self.spool.events, [])

    def test_the_lookup_repeats_when_the_file_changes_or_a_minute_passes(self):
        path = self.write()
        self.poll()
        self.write(status="busy", stamp=1001)
        self.poll()
        self.assertEqual(self.calls, [4102, 4102])
        self.poll(59.0)
        self.assertEqual(len(self.calls), 2)
        self.poll(1.0)
        self.assertEqual(len(self.calls), 3)

    def test_a_process_that_turns_up_alive_after_a_change_starts_the_session(self):
        self.write()
        self.poll()
        self.alive.add(4102)
        self.poll()
        self.assertEqual(self.spool.events, [])  # unchanged file inside the minute: still remembered as dead
        self.write(status="busy", stamp=1001)
        self.poll()
        self.assertEqual(self.spool.events, [("session.start", 4102)])
        for _ in range(3):
            self.poll()
        self.assertEqual(self.calls.count(4102), 2)  # a known session is never looked up again

    def test_the_memory_is_for_this_file_pid_and_session_only(self):
        self.write()
        self.poll()
        self.write(session="synthetic-b")  # same size, same mtime, other session
        self.poll()
        self.assertEqual(len(self.calls), 2)
        self.write(session="synthetic-b", status="running")  # same mtime, longer file
        self.poll()
        self.assertEqual(len(self.calls), 3)
        self.write(pid=4103, session="synthetic-b", status="running")  # the same name now holds another pid
        self.poll()
        self.assertEqual(self.calls[3:], [4103])
        self.write(session="synthetic-b", status="running")
        self.poll()
        (self.dir / "4102.json").unlink()
        self.poll()
        self.write(session="synthetic-b", status="running")  # the file came back: the old memory is gone
        self.poll()
        self.assertEqual(len(self.calls), 6)



@isolated_registry
class ProcessGroupSchemaTests(unittest.TestCase):
    """AUDIT-3: a process group keeps only the fields the probe emits; nothing unknown crosses ingestion."""

    FULL = {"tool": "codex", "label": "lane-1", "state": "live", "n": 2, "up": 90, "cpu": 1.5, "rss": 4096,
            "procs": 3, "act": "busy", "act_basis": "observed", "quiet": 4.0, "pids": [11, 12],
            "wt": "0123456789ab"}

    def setUp(self):
        import snapshot
        self.snapshot = snapshot

    def both(self, groups):
        reading = {"ok": True, "load": [0, 0, 0], "cores": 1, "mem_total": 1, "procs": groups}
        return self.snapshot.clean_procs(groups), self.snapshot.sane(reading)["procs"]

    def test_every_field_the_probe_emits_survives(self):
        for result in self.both([dict(self.FULL)]):
            self.assertEqual(result, [self.FULL])

    def test_unknown_fields_are_dropped_and_the_group_stays(self):
        for extra in ({"nested": {"a": {"b": [1, 2]}}}, {"extra": 1}, {"nested": {"x" * 300: "y"}},
                      {"legacy": None}, {"Tool": "x"}, {"": 0}):
            with self.subTest(extra=sorted(extra)):
                for result in self.both([dict(self.FULL, **extra)]):
                    self.assertEqual(result, [self.FULL])

    def test_a_group_with_only_the_required_field_keeps_only_it(self):
        for result in self.both([{"tool": "agy", "mystery": {"deep": 1}}]):
            self.assertEqual(result, [{"tool": "agy"}])

    def test_the_hub_stores_no_unknown_process_group_field(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        store = hub_store.Store(Path(temp.name) / "hub.sqlite")
        self.addCleanup(store.db.close)
        event = dict(v=1, kind="host.sample", host_id="alpha", epoch="a" * 32, boot_id="boot-1", host_seq=1,
                     ts=100.0, mono=20.0, provenance="observed", source={"adapter": "collector", "version": "1"},
                     data={"procs": [dict(self.FULL, nested={"deep": {"x": 1}}, extra="y")]})
        header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1", first_seq=1, last_seq=1, now=100.0)
        self.assertEqual(store.ingest("alpha", header, [json.dumps(event)], 0, 100.0), (1, 0, False))
        body = json.loads(store.db.execute("SELECT body FROM events").fetchone()[0])
        self.assertEqual(body["data"]["procs"], [self.FULL])


if __name__ == "__main__":
    unittest.main()
