"""Invented persisted refusal counters are validated before inbox use."""
import json
import os
from pathlib import Path

from tests.test_collector_spool import CollectorCase


class RefusedStateTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        writer = self.spool()
        self.state = dict(writer.state)
        writer.close()

    def test_malformed_refusal_state_is_rejected_on_load(self):
        for refused in (None, [], 1, "bad", {"claude_hooks": -1}, {"claude_hooks": True},
                        {"codex_hooks": 1.5}, {"agy_hooks": "1"}, {"accounts_inbox": None}):
            with self.subTest(refused=refused):
                (self.home / "state.json").write_text(json.dumps(dict(self.state, inbox_refused=refused)))
                with self.assertRaisesRegex(RuntimeError, "state unreadable"):
                    self.spool().close()

    def test_absent_empty_and_valid_refusal_counters_survive_restart(self):
        states = [self.state, dict(self.state, inbox_refused={}),
                  dict(self.state, inbox_refused={"claude_hooks": 0, "codex_hooks": 2,
                                                "agy_hooks": 3, "accounts_inbox": 4})]
        for state in states:
            with self.subTest(state=state):
                (self.home / "state.json").write_text(json.dumps(state))
                writer = self.spool()
                self.assertEqual(writer.state.get("inbox_refused"), state.get("inbox_refused"))
                writer.close()
