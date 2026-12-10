"""FC2b envelope privacy round trips; all inputs and readers are invented."""
import io
import json
import os
from pathlib import Path
import subprocess
from unittest.mock import patch

from tests.test_account_info import load
from tests.test_account_info import reading
from tests.test_collector_spool import CollectorCase
from tests.test_collector_codex import meta, line


class EnvelopePrivacyTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        self.names = patch.object(self.collector, "USER_NAMES", {"fixture-user"})
        self.names.start()
        self.addCleanup(self.names.stop)
        for name in ("run", "Popen"):
            guard = patch.object(subprocess, name, side_effect=AssertionError("no live commands"))
            guard.start()
            self.addCleanup(guard.stop)

    def ingest(self, private=("fixture-user", "203.0.113.9")):
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read 0", self.home, out, err, 100), 0)
        self.assertEqual(err.getvalue(), "")
        rows = out.getvalue().splitlines()
        store = load("hub_store").Store(self.home / "hub.sqlite")
        self.addCleanup(store.db.close)
        self.assertEqual(store.ingest("alpha", json.loads(rows[0]), rows[1:], 0, 100),
                         (len(rows) - 1, 0, False))
        # Check the persisted envelopes, not just the event data.
        stored = [dict(row) for row in store.db.execute("SELECT * FROM events")]
        serialized = json.dumps(stored)
        for planted in private:
            self.assertNotIn(planted, out.getvalue())
            self.assertNotIn(planted, serialized)
        return [json.loads(row) for row in rows[1:]]

    def test_register_and_rollout_source_versions_are_private_in_sqlite(self):
        register = self.home / "register"
        register.mkdir()
        (register / "4242.json").write_text(json.dumps(dict(pid=4242, sessionId="session-a",
            status="idle", version="2.1-fixture-user")))
        self.collector.ClaudeRegister(register, mono=lambda: 1,
                                      start_key=lambda pid: "start-a").poll(self.writer, 100)
        rollouts = self.home / "rollouts"
        folder = rollouts / "2026/01/01"
        folder.mkdir(parents=True)
        (folder / "rollout-a.jsonl").write_bytes(line(meta(id="session-b", cli_version="0.1-fixture-user")))
        self.collector.CodexRollouts(rollouts, mono=lambda: 1).poll(self.writer, 100)
        events = self.ingest()
        self.assertEqual(len(events), 2)
        self.assertEqual([event["source"]["version"] for event in events], ["", ""])

    def test_every_adapter_source_version_is_filtered_and_safe_versions_survive(self):
        adapters = ("collector", "sampler", "claude-register", "codex-rollout", "claude-hook",
                    "codex-hook", "agy-hook", "account-reader", "account-statusline", "future-adapter")
        for adapter in adapters:
            for version in ("203.0.113.9", "2.1-fixture-user", "1.2.3"):
                kind, data = "heartbeat", {}
                if adapter in ("codex-hook", "agy-hook"):
                    kind = "turn.stop"
                    data = dict(harness=adapter[:-5], session_id="session-a", hook_pid=4242)
                self.writer.emit(kind, data, 100, 1, adapter=adapter, version=version)
        events = self.ingest()
        self.assertEqual([event["source"]["version"] for event in events], ["", "", "1.2.3"] * len(adapters))

    def test_private_structural_envelope_strings_reserve_and_write_nothing(self):
        cases = (("adapter", "fixture-user"), ("adapter", "203.0.113.9"),
                 ("provenance", "fixture-user"), ("provenance", "203.0.113.9"))
        for field, planted in cases:
            with self.subTest(field=field, planted=planted):
                before = self.snapshot()
                with self.assertRaises(ValueError):
                    self.writer.emit("heartbeat", {}, 100, 1, **{field: planted})
                self.assertEqual(self.snapshot(), before)
        for field, value in (("kind", "heartbeat"), ("provenance", "observed"),
                             ("host_id", "alpha"), ("boot_id", "boot-alpha"),
                             ("epoch", self.writer.state["epoch"])):
            with self.subTest(field=field), patch.object(self.collector, "USER_NAMES", {value}):
                before = self.snapshot()
                with self.assertRaises(ValueError):
                    self.writer.emit("heartbeat", {}, 100, 1)
                self.assertEqual(self.snapshot(), before)

    def test_user_names_match_case_insensitively_at_word_and_path_boundaries(self):
        data = dict(sys={"FIXTURE-USER": "drop-with-key", "safe": ["Fixture-User", "worker FIXTURE-USER",
            "feature/Fixture-User/wip", "pre_fixture-user_post", "prefixfixture-usersuffix"]},
            procs=[dict(tool="codex", label="Fixture-User", state="idle")])
        self.writer.emit("host.sample", data, 100, 1, version="2.1-FIXTURE-USER")
        self.writer.emit("session.start", dict(harness="claude", pid=4242, session_id="session-a",
            name="Fixture-User", status="FIXTURE-USER"), 100, 1)
        events = self.ingest(private=("Fixture-User", "FIXTURE-USER"))
        sample = events[0]
        self.assertEqual(sample["data"]["sys"], {"safe": ["", "", "", "pre_fixture-user_post", "prefixfixture-usersuffix"]})
        self.assertEqual(sample["data"]["procs"][0]["label"], "codex")
        self.assertEqual(sample["source"]["version"], "")
        self.assertEqual((events[1]["data"]["name"], events[1]["data"]["status"]), ("", ""))

    def test_unmasked_emails_filtered_everywhere_but_cpu_at_sign_is_safe(self):
        email = "worker@example.invalid"
        cpu = "Core(TM) i9 CPU @ 3.20GHz"
        data = dict(sys={email: "drop-with-key", "nested": [email, "contact " + email, cpu]},
                    procs=[dict(tool="codex", label=email, state=email)])
        self.writer.emit("host.sample", data, 100, 1, version=email)
        events = self.ingest(private=(email,))
        self.assertEqual(events[0]["data"]["sys"], {"nested": ["", "", cpu]})
        self.assertEqual(events[0]["data"]["procs"][0], dict(tool="codex", label="codex", state=""))
        self.assertEqual(events[0]["source"]["version"], "")

    def test_masked_email_exception_is_only_exact_account_path(self):
        mask = "u•••@e•••.invalid"
        clean_data = self.collector._clean_data
        account = reading(account=dict(state="signed_in", email_masked=mask))
        extended = clean_data("accounts.reading", account)
        extended["elsewhere"] = {"email_masked": mask}
        with patch.object(self.collector, "_clean_data", return_value=extended):
            self.writer.emit("accounts.reading", extended, 100, 1)
        self.writer.emit("host.sample", {"sys": {"email_masked": mask}}, 100, 1)
        events = self.ingest(private=())
        self.assertEqual(events[0]["data"]["account"]["email_masked"], mask)
        self.assertEqual(events[0]["data"]["elsewhere"]["email_masked"], "")
        self.assertEqual(events[1]["data"]["sys"]["email_masked"], "")
