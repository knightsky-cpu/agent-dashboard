"""Refused inbox events never block later invented events; no live readers."""
import json
import os
from pathlib import Path
from unittest.mock import patch

from tests.test_account_info import reading, meter
from tests.test_collector_spool import CollectorCase


class RefusalTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        self.inbox = self.home / "inbox"
        self.inbox.mkdir(mode=0o700)

    def events(self):
        return [json.loads(line) for path in sorted(self.writer.folder.glob("*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def test_refusal_advances_drains_counts_and_survives_restart_for_every_reader(self):
        for harness in ("claude", "codex", "agy", "accounts"):
            with self.subTest(reader=harness):
                if harness == "accounts":
                    reader = self.collector.AccountsInbox(self.inbox, mono=lambda: 1)
                    path = self.inbox / "accounts-claude.jsonl"
                    bad = reading(source="statusline", meters=[meter()])
                    good = reading(source="statusline")
                    # Both lines belong to one provider; only the first meter
                    # collides with the invented user name.
                    kind = "accounts.reading"
                    private = {"all"}
                else:
                    reader = self.collector.ClaudeHooks(self.inbox, mono=lambda: 1, harness=harness)
                    path = self.inbox / (harness + "-session-a.jsonl")
                    good = dict(harness=harness, session_id="session-a", hook_pid=4242,
                                tool_name="Read", tool_use_id="use-a")
                    bad = dict(good, tool_name="fixture-user")
                    kind = "tool.start"
                    private = {"fixture-user"}
                lines = [dict(v=1, ts=100, kind=kind, data=data) for data in (bad, good)]
                path.write_text("".join(json.dumps(line) + "\n" for line in lines))
                before = len(self.events())
                with patch.object(self.collector, "USER_NAMES", private):
                    reader.poll(self.writer, 100)
                    reader.poll(self.writer, 101)
                self.assertEqual([event["data"] for event in self.events()[before:]], [good])
                self.assertEqual(list(self.inbox.iterdir()), [])
                self.assertEqual(self.writer.state["inbox_refused"][reader.state_key], 1)
        self.writer.close()
        self.writer = self.spool()
        self.assertEqual(self.writer.state["inbox_refused"],
                         {"claude_hooks": 1, "codex_hooks": 1, "agy_hooks": 1, "accounts_inbox": 1})

    def test_io_failure_rewinds_without_counting_and_next_poll_retries(self):
        path = self.inbox / "claude-session-a.jsonl"
        data = dict(harness="claude", session_id="session-a", hook_pid=4242,
                    tool_name="Read", tool_use_id="use-a")
        path.write_text(json.dumps(dict(v=1, ts=100, kind="tool.start", data=data)) + "\n")
        reader = self.collector.ClaudeHooks(self.inbox, mono=lambda: 1)
        with patch.object(self.writer, "emit", side_effect=OSError("fixture I/O failure")):
            reader.poll(self.writer, 100)
        self.assertEqual(self.writer.state["claude_hooks"][path.name]["offset"], 0)
        self.assertEqual(self.writer.state.get("inbox_refused", {}), {})
        self.assertTrue(path.exists())
        reader.poll(self.writer, 101)
        self.assertEqual([event["data"] for event in self.events()], [data])
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_invalid_line_is_counted_once_while_unsupported_report_and_clean_line_drain(self):
        path = self.inbox / "claude-session-a.jsonl"
        data = dict(harness="claude", session_id="session-a", hook_pid=4242,
                    tool_name="Read", tool_use_id="use-a")
        path.write_text("invalid-json\n" + json.dumps(dict(v=1, ts=100, kind="tool.start", data=data)) + "\n")
        reader = self.collector.ClaudeHooks(self.inbox, mono=lambda: 1)
        reader.poll(self.writer, 100)
        self.assertEqual([event["kind"] for event in self.events()], ["adapter.unsupported", "tool.start"])
        self.assertEqual(self.writer.state.get("inbox_refused"), {"claude_hooks": 1})
        self.assertEqual(list(self.inbox.iterdir()), [])
