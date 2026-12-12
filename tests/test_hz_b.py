"""HZ lane B hardening tests for the collector and statusline observer.

All data is invented. No live commands run.
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import reading
from tests.test_collector_spool import CollectorCase
from tests.test_collector_vitals import READING

ROOT = Path(__file__).resolve().parents[1]


class HzCase(CollectorCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.writer = self.spool()
        for guard in (patch.object(self.collector, "USER_NAMES", {"fixture-user"}),
                      patch.object(subprocess, "run", side_effect=AssertionError("no live command")),
                      patch.object(subprocess, "Popen", side_effect=AssertionError("no live command"))):
            guard.start()
            self.addCleanup(guard.stop)


class NonDictDataTests(HzCase):
    ADAPTERS = {"context.reading": "context-statusline", "handoff": "handoff",
                "git.worktrees": "sampler"}

    def test_emit_refuses_non_dict_data_for_every_kind(self):
        for kind in self.collector.DATA_KEYS:
            adapter = self.ADAPTERS.get(kind, "collector")
            for bad in (None, [], ["a"], "text", 7, ()):
                with self.subTest(kind=kind, bad=repr(bad)):
                    with self.assertRaises(self.collector.EventRefused):
                        self.writer.emit(kind, bad, 100, 1, adapter=adapter)
        self.assertEqual(self.writer.state["host_seq"], 0)

    def test_clean_data_refuses_non_dict_for_hook_adapters(self):
        for adapter in ("codex-hook", "agy-hook"):
            for kind in ("handoff", "tool.start", "host.vitals"):
                for bad in (None, [], "text", 7):
                    with self.subTest(adapter=adapter, kind=kind, bad=repr(bad)):
                        with self.assertRaises(ValueError):
                            self.collector._clean_data(kind, bad, adapter=adapter)


class HookAdapterGuardTests(HzCase):
    def test_hook_adapters_cannot_emit_non_hook_kinds(self):
        cases = (("host.vitals", dict(READING)),
                 ("accounts.reading", reading(source="statusline")),
                 ("host.sample", {"ok": True, "sys": {"cpu_pct": 1.0}}))
        for adapter in ("codex-hook", "agy-hook"):
            for kind, data in cases:
                with self.subTest(adapter=adapter, kind=kind):
                    with self.assertRaises(self.collector.EventRefused):
                        self.writer.emit(kind, dict(data), 100, 1, adapter=adapter)
        self.assertEqual(self.writer.state["host_seq"], 0)

    def test_same_data_is_accepted_from_the_collector_adapter(self):
        # Control: the refusals above come from the adapter guard, not the data.
        for kind, data in (("host.vitals", dict(READING)),
                           ("accounts.reading", reading(source="statusline")),
                           ("host.sample", {"ok": True, "sys": {"cpu_pct": 1.0}})):
            with self.subTest(kind=kind):
                self.writer.emit(kind, dict(data), 100, 1)
        self.assertEqual(self.writer.state["host_seq"], 3)


class EmailBoundaryTests(HzCase):
    def test_two_letter_tld_is_refused_and_one_letter_is_kept(self):
        # example.xx is a non-delegated two-letter TLD: fixture only.
        safe = self.collector._private_string_safe
        for text in ("a@example.xx", "worker@example.xx", "mail worker@sub.example.xx now",
                     "worker@a.bc"):
            with self.subTest(text=text):
                self.assertFalse(safe(text))
        for text in ("a@example.x", "worker@example.x", "worker@example"):
            with self.subTest(text=text):
                self.assertTrue(safe(text))

    def test_leading_dot_domain_start_offset(self):
        safe = self.collector._private_string_safe
        self.assertFalse(safe("worker@.example.com"))
        self.assertTrue(safe("worker@.c"))

    def test_two_letter_tld_blanked_end_to_end(self):
        self.writer.emit("host.sample", {"sys": {"note": "worker@example.xx"}}, 100, 1)
        self.assertEqual(self.writer.state["host_seq"], 1)
        line = (self.home / "spool").glob("*")
        text = b"".join(path.read_bytes() for path in line if path.is_file())
        self.assertNotIn(b"example.xx", text)


class UnicodeComparisonTests(HzCase):
    def refused(self, name, text):
        with patch.object(self.collector, "USER_NAMES", {name}):
            return not self.collector._private_string_safe(text)

    def test_compatibility_forms_fold_to_the_user_name(self):
        # Mathematical bold capital A: needs NFKC before casefold.
        self.assertTrue(self.refused("alice", "/Users/\U0001d400lice/work"))
        self.assertTrue(self.refused("alice", "\U0001d400lice"))

    def test_casefold_output_is_normalised_again(self):
        # Long s plus combining acute casefolds to s plus acute, which only
        # the second NFKC composes to the single precomposed letter.
        self.assertTrue(self.refused("\u015b", "\u017f\u0301"))
        self.assertTrue(self.refused("\u015b", "x \u017f\u0301 y"))
        # Full casefold splits these letters into base plus combining mark; only
        # the second NFKC puts them back, so the bare base letter is no match.
        for base, composed in (("j", "\u01f0"), ("h", "\u1e96"), ("t", "\u1e97")):
            with self.subTest(base=base):
                self.assertFalse(self.refused(base, composed))
                self.assertTrue(self.refused(base, base + " " + composed))

    def test_turkish_dotless_then_dot_above_is_one_i(self):
        # Dotless i then combining dot: the dotless fold must run first.
        self.assertTrue(self.refused("alice", "al\u0131\u0307ce"))
        self.assertTrue(self.refused("alice", "al\u0131ce"))
        self.assertTrue(self.refused("alice", "ali\u0307ce"))
        self.assertTrue(self.refused("al\u0131\u0307ce", "alice"))

    def test_unrelated_text_is_kept(self):
        self.assertFalse(self.refused("alice", "alicia"))
        self.assertFalse(self.refused("alice", "malice"))


class PrivacyFilterControlTests(HzCase):
    def test_tuple_container_with_non_string_key_is_refused(self):
        with self.assertRaises(self.collector.EventRefused):
            self.writer.emit("host.sample", {"sys": {"nested": ({1: "drop"},)}}, 100, 1)
        with self.assertRaises(ValueError):
            self.collector._string_keys({"nested": ({1: "drop"},)})
        self.assertEqual(self.writer.state["host_seq"], 0)

    def test_branch_placeholder_is_blank_when_it_is_a_user_name(self):
        private = {"branch": "203.0.113.9"}
        with patch.object(self.collector, "USER_NAMES", {"hidden"}):
            self.assertEqual(self.collector._privacy_data("git.worktrees", private), {"branch": ""})
        self.assertEqual(self.collector._privacy_data("git.worktrees", private), {"branch": "hidden"})

    def test_state_refusal_counts_need_string_keys(self):
        base = dict(self.writer.state)
        self.collector._validate_state(dict(base, inbox_refused={"alpha": 1}))
        for bad in ({1: 0}, {"alpha": -1}, {"alpha": True}, []):
            with self.subTest(bad=repr(bad)), self.assertRaises(ValueError):
                self.collector._validate_state(dict(base, inbox_refused=bad))


class PrivacyNitTests(HzCase):
    def test_tuple_values_are_filtered_item_by_item(self):
        result = self.collector._privacy_data("host.sample", {"sys": ("203.0.113.9", "ok", ("fixture-user",))})
        self.assertEqual(result, {"sys": ["", "ok", [""]]})

    def test_tuple_values_are_filtered_through_emit(self):
        self.writer.emit("host.sample", {"sys": {"note": ("203.0.113.9", "ok")}}, 100, 1)
        text = b"".join(path.read_bytes() for path in (self.home / "spool").glob("*") if path.is_file())
        self.assertNotIn(b"203.0.113.9", text)

    def test_empty_user_name_blanks_nothing(self):
        with patch.object(self.collector, "USER_NAMES", {"", "fixture-user"}):
            self.assertTrue(self.collector._private_string_safe("a  b"))
            self.assertTrue(self.collector._private_string_safe("a -- b"))
            self.assertFalse(self.collector._private_string_safe("a fixture-user b"))
            self.assertEqual(self.collector._privacy_data("host.sample", {"sys": {"note": "a  b"}}),
                             {"sys": {"note": "a  b"}})

    def test_label_falls_back_to_the_parent_tool(self):
        result = self.collector._privacy_data("host.sample", {
            "tool": "Read", "items": [{"label": "203.0.113.9"}, {"tool_name": "Edit", "label": "203.0.113.9"}]})
        self.assertEqual(result["items"], [{"label": "Read"}, {"tool_name": "Edit", "label": "Edit"}])


class TruncatedAddressModuleTests(unittest.TestCase):
    PAYLOAD = {"session_id": "session-a", "context_window": {"used_percentage": 12},
               "rate_limits": {"five_hour": {"used_percentage": 12, "resets_at": 2000000000}}}

    def load_observer(self, address_source):
        folder = Path(self.temp.name) / "scripts"
        shutil.copytree(ROOT / "skill/scripts", folder, ignore=shutil.ignore_patterns("__pycache__"))
        (folder / "lab_address.py").write_text(address_source)
        spec = importlib.util.spec_from_file_location("observer_truncated", str(folder / "statusline_observer.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def run_main(self, observer):
        home = Path(os.path.realpath(self.temp.name)) / "home"
        home.mkdir(mode=0o700)
        stream = io.BytesIO(json.dumps(self.PAYLOAD).encode())
        code = observer.main("claude", stream=stream, environ={"LAB_COLLECTOR_HOME": str(home)},
                             clock=lambda: 1000.0)
        inbox = home / "inbox"
        names = sorted(path.name for path in inbox.iterdir()) if inbox.exists() else []
        return code, names

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def test_control_full_module_writes_both_readings(self):
        observer = self.load_observer((ROOT / "skill/scripts/lab_address.py").read_text())
        self.assertEqual(self.run_main(observer), (0, ["accounts-claude.jsonl", "context-claude.jsonl"]))

    def test_module_that_fails_to_load_exits_cleanly_and_writes_nothing(self):
        source = (ROOT / "skill/scripts/lab_address.py").read_text()
        observer = self.load_observer(source[:len(source) // 2] + "\ndef broken(:\n")
        self.assertIsNone(observer._address)
        self.assertEqual(self.run_main(observer), (0, []))

    def test_module_missing_its_function_skips_context_and_never_raises(self):
        observer = self.load_observer('"""Truncated."""\nimport re\n')
        self.assertIsNotNone(observer._address)
        code, names = self.run_main(observer)
        self.assertEqual(code, 0)
        self.assertNotIn("context-claude.jsonl", names)

    def test_context_reading_is_skipped_directly_when_the_module_is_absent(self):
        observer = self.load_observer((ROOT / "skill/scripts/lab_address.py").read_text())
        self.assertIsNotNone(observer._context_metadata("claude", dict(self.PAYLOAD)))
        observer._address = None
        self.assertIsNone(observer._context_metadata("claude", dict(self.PAYLOAD)))


class ObserverCacheGapTests(unittest.TestCase):
    """Observer test gaps: bool in the identity, the 64 account cap, inbox refusal."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(os.path.realpath(self.temp.name)) / "home"
        spec = importlib.util.spec_from_file_location(
            "hz_observer", ROOT / "skill/scripts/statusline_observer.py")
        self.observer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.observer)

    def invoke(self, provider, payload, now):
        self.assertEqual(self.observer.main(provider, io.BytesIO(json.dumps(payload).encode()),
            {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: now), 0)

    def claude(self, percent, now):
        self.invoke("claude", {"rate_limits": {"five_hour": {"used_percentage": percent}}}, now)

    def rows(self, provider="claude"):
        return (self.home / ("inbox/accounts-%s.jsonl" % provider)).read_bytes().splitlines()

    def test_boolean_in_a_real_identity_does_not_match_an_equal_integer(self):
        self.claude(10, 100)
        cache = self.home / "accounts-claude.last"
        state = json.loads(cache.read_bytes())
        account, (fingerprint, stamp, identity) = next(iter(state.items()))
        # Real identity shape with the last part swapped for True; the inbox
        # reports the equal integer 1, so only the type check can refuse it.
        cache.write_bytes(json.dumps({account: [fingerprint, stamp, identity[:2] + [True]]}).encode())
        real = self.observer._inbox_identity
        with patch.object(self.observer, "_inbox_identity",
                          side_effect=lambda root, provider: real(root, provider)[:2] + [1]):
            self.claude(10, 101)
        self.assertEqual(len(self.rows()), 2)
        # Control: the same cache with a genuine integer suppresses the repeat.
        cache.write_bytes(json.dumps({account: [fingerprint, stamp, identity[:2] + [1]]}).encode())
        with patch.object(self.observer, "_inbox_identity",
                          side_effect=lambda root, provider: real(root, provider)[:2] + [1]):
            self.claude(10, 102)
        self.assertEqual(len(self.rows()), 2)

    def agy(self, index, now):
        self.invoke("agy", {"email": "%sx@%sx.invalid" % (chr(97 + index % 26), chr(97 + index // 26)),
                            "quota": {"gemini": {"remaining_fraction": .5}}}, now)

    def test_cache_holds_at_most_64_accounts_and_evicts_the_oldest(self):
        for index in range(65):
            self.agy(index, 100 + index)
        state = json.loads((self.home / "accounts-agy.last").read_bytes())
        self.assertEqual(len(state), 64)
        self.assertEqual(len(self.rows("agy")), 65)
        # The first account was evicted, so its repeat is written again.
        self.agy(0, 170)
        self.assertEqual(len(self.rows("agy")), 66)
        self.assertEqual(len(json.loads((self.home / "accounts-agy.last").read_bytes())), 64)

    def test_oversized_cache_is_discarded_not_trusted(self):
        self.agy(0, 100)
        cache = self.home / "accounts-agy.last"
        state = json.loads(cache.read_bytes())
        entry = next(iter(state.values()))
        cache.write_bytes(json.dumps({"k%d" % i: entry for i in range(65)}).encode())
        self.agy(0, 101)
        self.assertEqual(len(json.loads(cache.read_bytes())), 1)

    def identity_root(self):
        self.claude(10, 100)
        root = os.open(self.home, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, root)
        return root

    def test_inbox_identity_is_real_for_a_private_inbox(self):
        root = self.identity_root()
        info = (self.home / "inbox/accounts-claude.jsonl").stat()
        self.assertEqual(self.observer._inbox_identity(root, "claude"),
                         [info.st_dev, info.st_ino, info.st_size])

    def test_inbox_identity_refuses_an_inbox_that_is_not_private(self):
        root = self.identity_root()
        (self.home / "inbox").chmod(0o755)
        self.assertIsNone(self.observer._inbox_identity(root, "claude"))

    def test_inbox_identity_refuses_a_foreign_owned_inbox(self):
        root = self.identity_root()
        with patch.object(self.observer.os, "getuid", return_value=os.getuid() + 1):
            self.assertIsNone(self.observer._inbox_identity(root, "claude"))
