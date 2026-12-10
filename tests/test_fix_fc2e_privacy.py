"""Review 200 privacy regressions with invented data and no live commands."""
import io
import json
import os
from pathlib import Path
import subprocess
import unicodedata
from unittest.mock import patch

from tests.test_account_info import load
from tests.test_collector_spool import CollectorCase
from tests.test_collector_worktrees import data as worktrees
from tests import test_fix_fc2c_privacy as prior_privacy


class PrivacyTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        self.store = load("hub_store").Store(self.home / "hub.sqlite")
        self.addCleanup(self.store.db.close)
        for guard in (patch.object(self.collector, "USER_NAMES", {"fixture-user"}),
                      patch.object(subprocess, "run", side_effect=AssertionError("no live command")),
                      patch.object(subprocess, "Popen", side_effect=AssertionError("no live command"))):
            guard.start()
            self.addCleanup(guard.stop)

    def publish(self, data, kind="host.sample", **options):
        sequence = self.writer.state["host_seq"]
        self.writer.emit(kind, data, 100, 1, **options)
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read %d" % sequence,
                         self.home, out, err, 100), 0)
        self.assertEqual(err.getvalue(), "")
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(self.store.ingest("alpha", json.loads(lines[0]), lines[1:], sequence, 100),
                         (1, 0, False))
        return json.loads(lines[1])

    def test_invisibles_are_removed_before_composition_for_keys_values_and_version(self):
        for name in ("café", "cafe\u0301"):
            for invisible in ("\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u200e"):
                dirty = "cafe" + invisible + "\u0301"
                with self.subTest(name=name, invisible=ascii(invisible)), patch.object(
                        self.collector, "USER_NAMES", {name}):
                    event = self.publish({"sys": {"note": "/Users/" + dirty + "/work", dirty: "drop"}},
                                         version=dirty)
                    self.assertEqual(event["data"], {"sys": {"note": ""}})
                    self.assertEqual(event["source"]["version"], "")

    def test_every_cf_character_is_removed_for_name_address_and_email_comparisons(self):
        invisibles = [chr(point) for point in range(0x110000)
                      if unicodedata.category(chr(point)) == "Cf"]
        for invisible in invisibles:
            for dirty in ("fixture-" + invisible + "user", "203.0." + invisible + "113.9",
                          "worker＠exam" + invisible + "ple．invalid"):
                with self.subTest(invisible=ascii(invisible), dirty=ascii(dirty)):
                    self.assertFalse(self.collector._private_string_safe(dirty))
        clean = "café processor"
        self.assertEqual(self.publish({"sys": {"note": clean}})["data"], {"sys": {"note": clean}})

    def test_schema_key_usernames_only_refuse_or_publish_hub_valid_worktrees(self):
        for name in ("repo", "name", "branch", "worktrees", "id"):
            with self.subTest(name=name), patch.object(self.collector, "USER_NAMES", {name}):
                before, sequence = self.snapshot(), self.writer.state["host_seq"]
                try:
                    event = self.publish(worktrees(), kind="git.worktrees", adapter="sampler")
                except ValueError:
                    self.assertEqual(self.writer.state["host_seq"], sequence)
                    self.assertEqual(self.snapshot(), before)
                else:
                    self.assertNotIn('"' + name + '"', json.dumps(event["data"]))

    def test_schema_key_usernames_for_every_event_kind_never_crash_or_write_invalid_data(self):
        # Reuse the invented valid schemas, without inheriting their test cases.
        cases = prior_privacy.RoundTripTests.valid_cases(self)
        for kind, data, adapter in cases:
            keys = {path[-1] for path, is_key in self.locations(data) if is_key}
            for name in keys:
                with self.subTest(kind=kind, name=name), patch.object(self.collector, "USER_NAMES", {name}):
                    before, sequence = self.snapshot(), self.writer.state["host_seq"]
                    try:
                        self.publish(data, kind=kind, adapter=adapter)
                    except ValueError:
                        self.assertEqual(self.writer.state["host_seq"], sequence)
                        self.assertEqual(self.snapshot(), before)

    locations = prior_privacy.RoundTripTests.locations

    def test_private_hidden_placeholder_drops_only_affected_worktree(self):
        data = worktrees()
        items = data["repos"][0]["worktrees"]
        items[0]["branch"] = "feature/hidden/wip"
        items.append(dict(items[0], id="b" * 12, name="lane-y", branch="main"))
        items.append(dict(items[0], id="c" * 12, name="lane-z", branch=None, detached="a" * 7))
        expected = {"repos": [{"repo": "lab", "main_head": None, "worktrees": items[1:]}]}
        with patch.object(self.collector, "USER_NAMES", {"hidden"}):
            event = self.publish(data, kind="git.worktrees", adapter="sampler")
            self.assertEqual(event["data"], expected)
            self.assertNotIn("hidden", json.dumps(event))

    def test_turkish_dotted_and_dotless_i_fold_both_username_and_candidate(self):
        for name, dirty in (("alice", "ALİCE"), ("ALİCE", "alice"),
                            ("alice", "al\u0131ce"), ("al\u0131ce", "ALICE"),
                            ("alice", "ali\u0307ce"), ("ali\u0307ce", "alice")):
            with self.subTest(name=name, dirty=dirty), patch.object(self.collector, "USER_NAMES", {name}):
                event = self.publish({"sys": {"note": "path/" + dirty + "/leaf", dirty: "drop"}},
                                     version=dirty)
                self.assertEqual(event["data"], {"sys": {"note": ""}})
                self.assertEqual(event["source"]["version"], "")

    def test_version_address_and_email_spanning_character_64_are_blanked_before_slice(self):
        for version in ("v" * 58 + " 203.0.113.9", "v" * 52 + " worker@example.invalid"):
            for adapter in ("collector", "sampler", "claude-hook", "account-statusline"):
                with self.subTest(adapter=adapter, version=version):
                    event = self.publish({}, adapter=adapter, version=version)
                    self.assertEqual(event["source"]["version"], "")

    def test_email_with_leading_dot_is_filtered_in_values_keys_and_version(self):
        dirty = "worker@.example.invalid"
        event = self.publish({"sys": {"note": dirty, dirty: "drop"}}, version=dirty)
        self.assertEqual(event["data"], {"sys": {"note": ""}})
        self.assertEqual(event["source"]["version"], "")

    def test_non_string_keys_are_refused_before_reservation_at_every_depth(self):
        for key in (1234, True, None, ("tuple",)):
            for data in ({key: "drop"}, {"sys": {key: "drop"}},
                         {"sys": {"nested": [{key: "drop"}]}}):
                with self.subTest(key=key, data=data):
                    before, sequence = self.snapshot(), self.writer.state["host_seq"]
                    with self.assertRaises(ValueError):
                        self.writer.emit("host.sample", data, 100, 1)
                    self.assertEqual(self.writer.state["host_seq"], sequence)
                    self.assertEqual(self.snapshot(), before)
