"""PW2 sampler and wire controls; all inputs are synthetic."""
from contextlib import ExitStack
import copy
import json
import subprocess
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe


def data():
    return {"repos": [{"repo": "lab", "main_head": None, "worktrees": [{"id": "a" * 12, "name": "lane-x",
            "kind": "clone", "branch": "p4/demo", "detached": None, "missing": False,
            "head_mtime": 50.0, "head": None}]}]}


def invalid_heads():
    for key in ('head', 'main_head'):
        for bad in ('', 'a' * 6, 'a' * 8, 'A' * 7, 'g' * 7, 'a' * 7 + '\n',
                    True, 1, 1.0, [], {}, 'a' * 1000):
            value = data()
            target = value['repos'][0] if key == 'main_head' else value['repos'][0]['worktrees'][0]
            target[key] = bad
            yield value
        value = data()
        target = value['repos'][0] if key == 'main_head' else value['repos'][0]['worktrees'][0]
        del target[key]
        yield value


def hostile_data():
    cases = []
    for key, values in {
            "id": ("a" * 11, "a" * 13, "A" * 12, "g" * 12, 1, None, [], {}),
            "name": ("/private/name", "a@example.test", ".", "..", "a..b", "a\x00b", "a\nb", "a\\b", "a" * 65, "", None, [], {}),
            "kind": ("other", None, []),
            "branch": ("", "a@example.test", "/private/name", "../name", "a..b", "a\x00b", "a\tb", "a" * 121, 7, [], {}),
            "detached": ("z" * 7, "a" * 8, 7),
            "missing": (1, "false", None),
            "head_mtime": (True, "50", float("inf"), float("nan")),
    }.items():
        for value in values:
            item = data()
            item["repos"][0]["worktrees"][0][key] = value
            cases.append(item)
    for name in ("", ".", "/private/name", "a@example.test", "..", "x\x01y", "x" * 65, None, [], {}):
        item = data()
        item["repos"][0]["repo"] = name
        cases.append(item)
    for key in data()["repos"][0]["worktrees"][0]:
        item = data()
        del item["repos"][0]["worktrees"][0][key]
        cases.append(item)
    for part in (None, [], {}, {"repos": None}, {"repos": [None]},
                 {"repos": [{"repo": "lab", "worktrees": None}]},
                 {"repos": data()["repos"] * 41}):
        cases.append(part)
    item = data()
    item["repos"][0]["worktrees"] *= 201
    cases.append(item)
    for location in ("data", "repo", "worktree"):
        item = data()
        target = item if location == "data" else item["repos"][0]
        if location == "worktree":
            target = target["worktrees"][0]
        target["cwd"] = "/private/sentinel"
        cases.append(item)
    for branch, detached in ((None, None), ("main", "a" * 7)):
        item = data()
        item["repos"][0]["worktrees"][0].update(branch=branch, detached=detached)
        cases.append(item)
    for detached in ("A" * 7, "a" * 6, "a" * 8, "", [], {}, 7, "z" * 7):
        item = data()
        item["repos"][0]["worktrees"][0].update(branch=None, detached=detached)
        cases.append(item)
    for value in ("", {}, 1, True):
        cases.append({"repos": value})
        cases.append({"repos": [{"repo": "lab", "worktrees": value}]})
    for key in ("repo", "worktrees"):
        item = data()
        del item["repos"][0][key]
        cases.append(item)
    for amount, separate in ((41, True), (201, False)):
        entries = []
        for index in range(amount):
            entry = copy.deepcopy(data()["repos"][0]["worktrees"][0])
            entry["id"] = "%012x" % index
            entries.append(entry)
        cases.append({"repos": [{"repo": "lab", "worktrees": [entry]} for entry in entries]}
                     if separate else {"repos": [{"repo": "lab", "worktrees": entries}]})
    duplicate = data()
    duplicate["repos"][0]["worktrees"] *= 2
    cases.append(duplicate)
    return cases


class WireTests(CollectorCase):
    def test_commit_prefixes_are_exact_and_invalid_samples_reserve_no_sequence(self):
        self.config()
        spool = self.spool()
        for head in (None, '0123abc', 'abcdef0'):
            value = data()
            value['repos'][0]['main_head'] = head
            value['repos'][0]['worktrees'][0]['head'] = head
            self.assertEqual(self.collector._clean_data('git.worktrees', value, 'sampler'), value)
            spool.emit('git.worktrees', value, 100, 10, adapter='sampler')
        refused = 0
        for value in invalid_heads():
            with self.assertRaises(self.collector.EventRefused):
                spool.emit('git.worktrees', value, 100, 10, adapter='sampler')
            refused += 1
        self.assertEqual(refused, 26)
        self.assertEqual(spool.state['host_seq'], 3)

    def test_git_worktrees_kind_keeps_exact_valid_fields_and_rejects_hostile_fields(self):
        self.assertIn("git.worktrees", self.collector.DATA_KEYS)
        self.assertEqual(self.collector._clean_data("git.worktrees", data(), "sampler"), data())
        for value in hostile_data():
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.collector._clean_data("git.worktrees", value, "sampler")
        with self.assertRaises(ValueError):
            self.collector._clean_data("git.worktrees", data(), "collector")
        detached = data()
        detached["repos"][0]["worktrees"][0].update(branch=None, detached="b" * 7, head_mtime=None)
        self.assertEqual(self.collector._clean_data("git.worktrees", detached, "sampler"), detached)
        self.assertEqual(self.collector._clean_data("git.worktrees", {"repos": []}, "sampler"), {"repos": []})
        boundary = {"repos": []}
        for index in range(40):
            repo = copy.deepcopy(data()["repos"][0])
            repo["worktrees"] = [dict(repo["worktrees"][0], id="%012x" % (5 * index + n)) for n in range(5)]
            boundary["repos"].append(repo)
        self.assertEqual(self.collector._clean_data("git.worktrees", boundary, "sampler"), boundary)

    def test_wt_in_host_sample_is_validated_before_string_capping(self):
        for value in ("", "a" * 11, "a" * 13, "A" * 12, "/private/name", True, 2, "g" * 12, [], {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.collector._clean_data("host.sample", {"procs": [{"wt": value}]}, "sampler")
        for value in (None, "a" * 12):
            sample = {"procs": [{"wt": value, "tool": "codex"}]}
            self.assertEqual(self.collector._clean_data("host.sample", sample, "sampler"), sample)

    def test_exact_name_and_branch_maxima_and_optional_sample_links(self):
        value = data()
        value["repos"][0]["repo"] = "r"
        value["repos"][0]["worktrees"][0].update(name="n", branch="b")
        self.assertEqual(self.collector._clean_data("git.worktrees", value, "sampler"), value)
        value["repos"][0]["repo"] = "r" * 64
        value["repos"][0]["worktrees"][0].update(name="n" * 64, branch="b" * 120)
        self.assertEqual(self.collector._clean_data("git.worktrees", value, "sampler"), value)
        for mtime in (None, 0, -1, 0.5):
            value["repos"][0]["worktrees"][0]["head_mtime"] = mtime
            self.assertEqual(self.collector._clean_data("git.worktrees", value, "sampler"), value)
        for sample in ({}, {"procs": None}, {"procs": {}}, {"procs": [None, {}, "legacy"]}):
            self.assertEqual(self.collector._clean_data("host.sample", sample, "sampler"), sample)
        value = {"repos": [{"repo": "lab", "main_head": None, "worktrees": []}]}
        self.assertEqual(self.collector._clean_data("git.worktrees", value, "sampler"), value)
        self.assertEqual(self.collector._clean_data("heartbeat", {"procs": [{"wt": "invalid"}]},
                                                   "collector"), {})

    def test_adapters_cannot_forge_inferred_handoff_metadata(self):
        self.config()
        spool = self.spool()
        valid = {'from_pid': 42, 'from_tool': 'codex', 'to': 'beta', 'label': 'build-lane-1'}
        for adapter in ('handoff', 'sampler', 'hub', 'collector'):
            for value in (dict(valid, inferred=True), dict(valid, to_host='beta'),
                          {'to_host': 'beta', 'label': 'build-lane-1', 'inferred': True}):
                with self.subTest(adapter=adapter, value=value), self.assertRaises(self.collector.EventRefused):
                    spool.emit('handoff', value, 100, 10, provenance='inferred', adapter=adapter)
        self.assertEqual(spool.state['host_seq'], 0)


class SamplingTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        for name in ("run", "Popen"):
            self.stack.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))
        self.config()
        self.writer = self.spool()
        self.current = data()
        self.probe = fake_probe()
        self.probe.discover_worktrees = lambda cwds, home: (copy.deepcopy(self.current), {101: "a" * 12})
        def processes(darwin, worktrees=None):
            links = worktrees({101: "/invented/lab"}) if worktrees else {}
            return [{"tool": "codex", "label": "lane-x", "pids": [101], "wt": links.get(101)}]
        self.probe.processes = processes

    def sample(self, mono):
        self.collector.sample_once(self.writer, self.probe, False, lambda pid: None,
                                   lambda key: None, 1000 + mono, mono)

    def events(self, kind):
        return [event for path in sorted(self.writer.folder.glob("seg-*.jsonl"))
                for event in map(json.loads, path.read_text().splitlines()) if event["kind"] == kind]

    def test_emit_first_then_60_seconds_and_set_changes_and_link_samples(self):
        self.sample(10)
        self.assertEqual(len(self.events("git.worktrees")), 1)
        self.sample(69.999)
        self.assertEqual(len(self.events("git.worktrees")), 1)
        self.sample(70)
        self.assertEqual(len(self.events("git.worktrees")), 2)
        self.current["repos"][0]["worktrees"][0]["branch"] = "p4/next"
        self.sample(71)
        self.assertEqual(len(self.events("git.worktrees")), 3)
        self.current = {"repos": []}
        self.sample(72)
        self.assertEqual(self.events("git.worktrees")[-1]["data"], {"repos": []})
        self.assertTrue(all(event["source"]["adapter"] == "sampler" for event in self.events("git.worktrees")))
        self.assertEqual(self.events("host.sample")[0]["data"]["procs"][0]["wt"], "a" * 12)
        self.assertNotIn("/invented", json.dumps(self.events("host.sample") + self.events("git.worktrees")))

    def test_commit_changes_emit_at_next_sample_before_the_periodic_deadline(self):
        self.sample(10)
        self.current['repos'][0]['main_head'] = 'aaaaaaa'
        self.sample(11)
        self.current['repos'][0]['worktrees'][0]['head'] = 'bbbbbbb'
        self.sample(12)
        self.sample(13)
        events = self.events('git.worktrees')
        self.assertEqual(len(events), 3)
        self.assertEqual(events[-1]['data'], self.current)

    def test_failed_discovery_does_not_clear_inventory_or_leak_and_retries(self):
        self.sample(10)
        self.probe.discover_worktrees = lambda *args: (_ for _ in ()).throw(OSError("private-sentinel"))
        with patch("sys.stderr") as err:
            self.sample(11)
        self.assertNotIn("private-sentinel", str(err.mock_calls))
        self.assertEqual(len(self.events("git.worktrees")), 1)
        self.assertIsNone(self.events("host.sample")[-1]["data"]["procs"][0]["wt"])
        self.current = {"repos": []}
        self.probe.discover_worktrees = lambda cwds, home: (self.current, {})
        self.sample(12)
        self.assertEqual(self.events("git.worktrees")[-1]["data"], {"repos": []})

    def test_order_alone_does_not_emit_and_restart_emits_immediately(self):
        entry = self.current["repos"][0]["worktrees"][0]
        self.current["repos"][0]["worktrees"].append(dict(entry, id="b" * 12, name="lane-y"))
        self.sample(10)
        self.current["repos"][0]["worktrees"].reverse()
        self.sample(11)
        self.assertEqual(len(self.events("git.worktrees")), 1)
        self.writer.close()
        self.writer = self.spool()
        self.sample(12)
        self.assertEqual(len(self.events("git.worktrees")), 2)

    def test_real_probe_grouping_and_sampler_share_one_discovery_and_inventory(self):
        from tests.test_probe_worktrees import load_probe, identity
        repo = self.home.parent / "lab"
        (repo / ".git").mkdir(parents=True)
        (repo / ".git/HEAD").write_text("ref: refs/heads/p4/demo\n")
        real = load_probe()
        fake = fake_probe()
        self.probe = real
        with ExitStack() as stack:
            for name, value in (("process_table", {101: dict(ppid=1, tool="codex", up=1, cpu=0.0, rss=1)}),
                                ("cwd_names", {101: str(repo)}), ("tmux_panes", {}),
                                ("claude_register", {}), ("open_files", {})):
                stack.enter_context(patch.object(real, name, return_value=value))
            stack.enter_context(patch.object(real, "metrics_linux", fake.metrics_linux))
            stack.enter_context(patch.object(real, "system_detail", fake.system_detail))
            discovery = stack.enter_context(patch.object(real, "discover_worktrees", wraps=real.discover_worktrees))
            self.sample(10)
        discovery.assert_called_once_with({101: str(repo)}, self.home)
        wt = self.events("git.worktrees")[0]["data"]["repos"][0]["worktrees"][0]
        self.assertEqual(wt["id"], identity(repo))
        self.assertEqual(self.events("host.sample")[0]["data"]["procs"][0]["wt"], wt["id"])
