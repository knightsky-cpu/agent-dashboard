"""Collector audit regressions using invented, private fixture trees only."""
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase, ROOT
from tests.test_account_info import load


class CollectorFixTests(CollectorCase):
    def events(self):
        return [json.loads(line) for path in sorted((self.home / "spool").glob("*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def test_recent_pull_parses_only_a_small_tail(self):
        self.config()
        writer = self.spool()
        writer.state["host_seq"] = 4000
        writer.save_state()
        path = writer.folder / "seg-000000000001.jsonl"
        event = dict(epoch=writer.state["epoch"], kind="host.sample", data={"padding": "x" * 5000})
        with path.open("wb") as stream:
            for seq in range(1, 4001):
                stream.write(self.collector._json_line(dict(event, host_seq=seq)).encode())
        before = self.snapshot()
        out, err = io.StringIO(), io.StringIO()
        started = time.process_time()
        with patch.object(self.collector.json, "loads", wraps=json.loads) as parsed:
            code = self.collector.read_command("read 3995", self.home, out, err, 1000)
        self.pull_cpu = time.process_time() - started
        self.parse_count = parsed.call_count
        self.assertEqual((code, err.getvalue()), (0, ""))
        values = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(values[0]["last_seq"], 4000)
        self.assertEqual([v["host_seq"] for v in values[1:]], list(range(3996, 4001)))
        self.assertLess(parsed.call_count, 50, "recent pull parsed the whole segment")
        self.assertEqual(self.snapshot(), before)

    def test_binary_seek_preserves_ranges_with_invalid_lines_and_torn_tail(self):
        self.config()
        writer = self.spool()
        writer.state["host_seq"] = 150
        writer.save_state()
        path = writer.folder / "seg-000000000001.jsonl"
        rows = []
        for seq in range(1, 101):
            if seq % 7 == 0:
                rows.append(b"broken\n")
            else:
                rows.append(self.collector._json_line(dict(epoch=writer.state["epoch"], host_seq=seq)).encode())
        path.write_bytes(b"".join(rows) + b'{"host_seq":151')
        for since in range(102):
            out, err = io.StringIO(), io.StringIO()
            self.assertEqual(self.collector.read_command("read %d 3" % since, self.home, out, err, 1000), 0)
            values = [json.loads(line) for line in out.getvalue().splitlines()]
            self.assertEqual(values[0]["last_seq"], 100)
            self.assertEqual([v["host_seq"] for v in values[1:]],
                             [n for n in range(1, 101) if n > since and n % 7][:3])

    def test_rollout_bad_metadata_fields_are_independent(self):
        self.config()
        writer = self.spool()
        root = self.home / "rollouts"
        folder = root / "2026/01/01"
        folder.mkdir(parents=True)
        for index, (sid, version) in enumerate((("unit@example.invalid", "1.0"),
                                               ("session-ok", "unit@example.invalid"))):
            path = folder / ("rollout-%d.jsonl" % index)
            path.write_text(json.dumps(dict(type="session_meta", payload=dict(id=sid, cli_version=version))) + "\n")
            os.utime(path, (1000, 1000))
        self.collector.CodexRollouts(root).poll(writer, 1000)
        self.assertNotIn("unit@example.invalid", json.dumps(writer.state) + json.dumps(self.events()))
        starts = [event for event in self.events() if event["kind"] == "session.start"]
        self.assertEqual([event["data"]["session_id"] for event in starts], ["session-ok"])
        self.assertEqual(starts[0]["source"]["version"], "")

    def test_register_and_rollout_free_text_is_removed_before_state_and_spool(self):
        self.config()
        writer = self.spool()
        folder = self.home / "register"
        folder.mkdir()
        dirty = "deploy 192.0.2.9"
        register = dict(pid=4242, sessionId="session-a", status="idle", name=dirty,
                        kind="unit@example.invalid", entrypoint="/private/tree", version=dirty,
                        procStart=dirty)
        (folder / "4242.json").write_text(json.dumps(register))
        self.collector.ClaudeRegister(folder, start_key=lambda pid: "start-a").poll(writer, 1000)
        first = self.events()[0]["data"]
        self.assertEqual(first["session_id"], "session-a")
        self.assertEqual(first["status"], "idle")
        for key in ("name", "kind", "entrypoint", "version", "proc_start"):
            self.assertFalse(first.get(key), key)
        self.assertNotIn(dirty, json.dumps(writer.state))
        # Bad required identifiers must not create persistent session identities.
        register.update(sessionId=dirty, status=dirty)
        (folder / "4242.json").write_text(json.dumps(register))
        self.collector.ClaudeRegister(folder, start_key=lambda pid: "start-a").poll(writer, 1001)
        self.assertNotIn(dirty, json.dumps(self.events()) + json.dumps(writer.state))
        root = self.home / "rollouts"
        path = root / "2026/01/01/rollout-a.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(type="session_meta", payload=dict(id=dirty, cli_version=dirty))) + "\n")
        os.utime(path, (1000, 1000))
        adapter = self.collector.CodexRollouts(root)
        adapter.poll(writer, 1000)
        self.assertNotIn(dirty, json.dumps(self.events()) + json.dumps(writer.state))

    def test_rollout_turn_identifier_is_validated(self):
        self.config()
        writer = self.spool()
        root = self.home / "rollouts"
        path = root / "2026/01/01/rollout-a.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(type="session_meta", payload=dict(id="session-a", cli_version="1.0"))) + "\n")
        os.utime(path, (1000, 1000))
        adapter = self.collector.CodexRollouts(root)
        adapter.poll(writer, 1000)
        with path.open("a") as stream:
            for turn in ("unit@example.invalid", "turn-ok"):
                stream.write(json.dumps(dict(type="event_msg", payload=dict(type="task_started", turn_id=turn))) + "\n")
        adapter.poll(writer, 1001)
        turns = [v["data"]["turn_id"] for v in self.events() if v["kind"] == "turn.start"]
        self.assertEqual(turns, ["turn-ok"])

    def test_tracked_rollout_survives_outside_fifty_and_resumes_after_restart(self):
        self.config()
        writer = self.spool()
        root = self.home / "rollouts"
        folder = root / "2026/01/01"
        folder.mkdir(parents=True)
        first = folder / "rollout-first.jsonl"
        first.write_text(json.dumps(dict(type="session_meta", payload=dict(id="session-first", cli_version="1.0"))) + "\n")
        os.utime(first, (1000, 1000))
        adapter = self.collector.CodexRollouts(root)
        adapter.poll(writer, 1000)
        for index in range(50):
            path = folder / ("rollout-%02d.jsonl" % index)
            path.write_text(json.dumps(dict(type="session_meta", payload=dict(id="session-%d" % index, cli_version="1.0"))) + "\n")
            os.utime(path, (1001, 1001))
        adapter.poll(writer, 1001)
        self.assertIn(first.relative_to(root).as_posix(), writer.state["codex"])
        writer.close()
        writer = self.spool()
        with first.open("a") as stream:
            stream.write(json.dumps(dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-new"))) + "\n")
        os.utime(first, (1002, 1002))
        adapter.poll(writer, 1002)
        events = [v for v in self.events() if v["data"].get("session_id") == "session-first"]
        self.assertEqual([v["kind"] for v in events], ["session.start", "turn.start"])
        adapter.poll(writer, 87403)
        self.assertEqual(writer.state["codex"], {})

    def test_install_lists_include_import_dependencies_and_observer(self):
        doc = (ROOT / "docs/p1-design.md").read_text()
        installed = doc.split("**Installed files:**", 1)[1].split("\n", 1)[0]
        runbook = doc.split("2. **Install:**", 1)[1].split("\n", 1)[0]
        for line in (installed, runbook):
            for name in ("collector.py", "probe.py", "lab_address.py", "account_reader.py", "accounts_feed.py", "deploy_code.py", "statusline_observer.py"):
                self.assertIn(name, line)
        # A documented install must import/read successfully with accounts off.
        bindir = self.home / "bin"
        bindir.mkdir(parents=True)
        for name in ("collector", "probe", "lab_address", "account_reader", "accounts_feed", "deploy_code", "statusline_observer"):
            shutil.copyfile(ROOT / "skill/scripts" / (name + ".py"), bindir / (name + ".py"))
        done = subprocess.run([sys.executable, "-I", str(bindir / "collector.py"), "read", "0"],
                              env=dict(os.environ, LAB_COLLECTOR_HOME=str(self.home)),
                              capture_output=True, timeout=10)
        self.assertEqual((done.returncode, done.stderr), (3, b"not initialized\n"))


class ObserverFixTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))

    def test_unchanged_readings_wait_sixty_seconds_until_inbox_drain(self):
        payload = dict(rate_limits={"five_hour": dict(used_percentage=12)})
        def invoke(now, value=payload, provider="claude"):
            module = load("statusline_observer")
            self.assertEqual(module.main(provider, io.BytesIO(json.dumps(value).encode()),
                {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: now), 0)
        for now in (100, 100, 101, 159):
            invoke(now)
        path = self.home / "inbox/accounts-claude.jsonl"
        self.assertEqual(len(path.read_bytes().splitlines()), 1)
        path.unlink()  # Collector drains and retires the inbox between renders.
        invoke(159)
        self.assertEqual(len(path.read_bytes().splitlines()), 1)  # FC1d: missing inbox is stale.
        invoke(160)
        self.assertEqual(len(path.read_bytes().splitlines()), 1)
        invoke(219)
        self.assertEqual(len(path.read_bytes().splitlines()), 2)
        invoke(220, dict(rate_limits={"five_hour": dict(used_percentage=13)}))
        self.assertEqual(len(path.read_bytes().splitlines()), 3)
        invoke(162, dict(email="unit@example.invalid", quota={"gemini": dict(remaining_fraction=.5)}), "agy")
        self.assertEqual(len((self.home / "inbox/accounts-agy.jsonl").read_bytes().splitlines()), 1)

    def test_failed_append_does_not_consume_unchanged_reading(self):
        module = load("statusline_observer")
        payload = json.dumps(dict(rate_limits={"five_hour": dict(used_percentage=12)})).encode()
        def invoke():
            module.main("claude", io.BytesIO(payload), {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: 100)
        with patch.object(module, "_append", return_value=None):
            invoke()
        invoke()
        path = self.home / "inbox/accounts-claude.jsonl"
        self.assertEqual(len(path.read_bytes().splitlines()), 1)
        # Fingerprint files never hold account names, raw payloads or addresses.
        state = json.loads((self.home / "accounts-claude.last").read_bytes())
        for key, (fingerprint, stamp, identity) in state.items():
            self.assertRegex(key, r"^[a-f0-9]{64}$")
            self.assertRegex(fingerprint, r"^[a-f0-9]{64}$")
            self.assertEqual(stamp, 100)
            info = path.stat()
            self.assertEqual(identity, [info.st_dev, info.st_ino, info.st_size])


class ProbeFixTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))

    def test_home_repository_and_linked_checkout_do_not_publish_user_name(self):
        probe = load("probe")
        home = self.home / "fixture-user"
        (home / ".git").mkdir(parents=True)
        (home / ".git/HEAD").write_text("ref: refs/heads/main\n")
        cwd = home / "work/notes"
        cwd.mkdir(parents=True)
        with ExitStack() as stack:
            stack.enter_context(patch.object(probe, "HOMES", {str(home)}))
            stack.enter_context(patch.object(probe, "USER_NAMES", {"fixture-user"}))
            stack.enter_context(patch.object(subprocess, "run", side_effect=AssertionError("no real reader")))
            data, links = probe.discover_worktrees({4242: str(cwd)})
            nested = home / "nested"
            (nested / ".git").mkdir(parents=True)
            (nested / ".git/HEAD").write_text("ref: refs/heads/main\n")
            normal, normal_links = probe.discover_worktrees({4243: str(nested)})
            admin = home / ".git/worktrees/lane-1"
            admin.mkdir(parents=True)
            linked = self.home / "lane-1"
            linked.mkdir()
            (linked / ".git").write_text("gitdir: " + str(admin) + "\n")
            (admin / "commondir").write_text("../..\n")
            (admin / "HEAD").write_text("ref: refs/heads/lane\n")
            (admin / "gitdir").write_text(str(linked / ".git") + "\n")
            linked_data, linked_links = probe.discover_worktrees({4244: str(linked)})
        self.assertEqual((data, links), ({"repos": []}, {}))
        self.assertEqual((linked_data, linked_links), ({"repos": []}, {}))
        self.assertEqual(normal["repos"][0]["repo"], "nested")
        self.assertIn(4243, normal_links)


if __name__ == "__main__":
    unittest.main()
