"""Retry checkpoints for every shared inbox reader, using invented events."""
import json
import os
from pathlib import Path
import subprocess
from unittest.mock import patch

from tests.test_account_info import reading
from tests.test_collector_spool import CollectorCase


class WriteFailureTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        self.inbox = self.home / "inbox"
        self.inbox.mkdir(mode=0o700)
        for name in ("run", "Popen"):
            guard = patch.object(subprocess, name, side_effect=AssertionError("no live command"))
            guard.start()
            self.addCleanup(guard.stop)

    def prepare(self, harness):
        if harness == "accounts":
            reader = self.collector.AccountsInbox(self.inbox, mono=lambda: 1)
            data, kind = reading(source="statusline"), "accounts.reading"
            names = ("accounts-claude.jsonl", "accounts-agy.jsonl")
        else:
            reader = self.collector.ClaudeHooks(self.inbox, mono=lambda: 1, harness=harness)
            data = dict(harness=harness, session_id="session-a", hook_pid=4242,
                        tool_name="Read", tool_use_id="use-a")
            kind = "tool.start"
            names = (harness + "-session-a.jsonl", harness + "-session-b.jsonl")
        for name in names:
            payload = dict(data, provider="agy") if name == "accounts-agy.jsonl" else data
            if name.endswith("-session-b.jsonl"):
                payload = dict(data, session_id="session-b")
            (self.inbox / name).write_text(json.dumps(dict(v=1, ts=100, kind=kind, data=payload)) + "\n")
        return reader, names

    def assert_retryable(self, reader, names):
        state = json.loads((self.home / "state.json").read_text())
        for name in names:
            self.assertTrue((self.inbox / name).exists())
            self.assertEqual(state.get(reader.state_key, {}).get(name, {"offset": 0})["offset"], 0)
        self.assertEqual(state.get("inbox_refused", {}), {})

    def retry_after_restart(self, reader):
        before = self.writer.state["host_seq"]
        self.writer.close()
        self.writer = self.spool()
        reader.poll(self.writer, 101)
        self.assertEqual(list(self.inbox.iterdir()), [])
        events = [json.loads(line) for path in self.writer.folder.glob("*.jsonl")
                  for line in path.read_bytes().splitlines()]
        self.assertEqual(len([event for event in events if event["host_seq"] > before]), 2)

    def test_damaged_spool_rewinds_and_restart_retries_for_every_reader(self):
        for harness in ("claude", "codex", "agy", "accounts"):
            with self.subTest(reader=harness):
                reader, names = self.prepare(harness)
                self.writer._damaged = True
                with self.assertRaisesRegex(RuntimeError, "spool damaged"):
                    reader.poll(self.writer, 100)
                self.assert_retryable(reader, names)
                self.retry_after_restart(reader)

    def test_all_append_failures_rewind_including_validity_exception_types(self):
        for harness in ("claude", "codex", "agy", "accounts"):
            for failure in (OSError, RuntimeError, ValueError, TypeError, KeyError):
                with self.subTest(reader=harness, failure=failure.__name__):
                    reader, names = self.prepare(harness)
                    with patch.object(self.collector.os, "write", side_effect=failure("fixture write failure")):
                        try:
                            reader.poll(self.writer, 100)
                        except failure:
                            pass
                    self.assert_retryable(reader, names)
                    self.retry_after_restart(reader)

    def test_state_save_failure_rewinds_instead_of_becoming_a_refusal(self):
        reader, names = self.prepare("claude")
        save = self.writer.save_state
        calls = []

        def fail_first_save():
            calls.append(1)
            if len(calls) == 1:
                raise ValueError("fixture save failure")
            save()

        with patch.object(self.writer, "save_state", side_effect=fail_first_save):
            reader.poll(self.writer, 100)
        state = json.loads((self.home / "state.json").read_text())
        self.assertEqual(state[reader.state_key][names[0]]["offset"], 0)
        self.assertEqual(state.get("inbox_refused", {}), {})
        reader.poll(self.writer, 101)
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_first_file_damage_does_not_skip_the_second_file(self):
        reader, names = self.prepare("claude")
        with patch.object(self.collector.os, "write", side_effect=OSError("fixture append failure")), \
                patch.object(self.collector.os, "ftruncate", side_effect=OSError("fixture rollback failure")):
            with self.assertRaisesRegex(RuntimeError, "spool damaged"):
                reader.poll(self.writer, 100)
        self.assertTrue(self.writer._damaged)
        self.assert_retryable(reader, names)
        self.retry_after_restart(reader)
