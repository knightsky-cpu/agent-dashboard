"""FC1d F4 regressions using invented readings in private temporary homes."""
import fcntl
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load


class F4Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(os.path.realpath(self.temp.name)) / "home"
        self.observer = load("statusline_observer")

    def invoke(self, percent, now):
        payload = json.dumps({"rate_limits": {"five_hour": {"used_percentage": percent}}}).encode()
        self.assertEqual(self.observer.main("claude", io.BytesIO(payload),
            {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: now), 0)

    def percentages(self):
        return [json.loads(row)["data"]["meters"][0]["used_percent"]
                for row in (self.home / "inbox/accounts-claude.jsonl").read_bytes().splitlines()]

    def test_cache_records_committed_inbox_identity_and_size(self):
        self.invoke(10, 100)
        info = (self.home / "inbox/accounts-claude.jsonl").stat()
        state = json.loads((self.home / "accounts-claude.last").read_bytes())
        self.assertEqual(len(state), 1)
        for fingerprint, stamp, identity in state.values():
            self.assertRegex(fingerprint, r"^[a-f0-9]{64}$")
            self.assertEqual(stamp, 100)
            self.assertEqual(identity, [info.st_dev, info.st_ino, info.st_size])

    def test_stale_inbox_is_written_even_for_unchanged_reading(self):
        path = self.home / "inbox/accounts-claude.jsonl"
        for mutation in ("missing", "smaller", "same-size-replacement"):
            with self.subTest(mutation=mutation):
                self.invoke(10, 100)
                if mutation == "missing":
                    path.unlink()
                elif mutation == "smaller":
                    path.write_bytes(b"")
                else:
                    replacement = path.with_name("replacement")
                    replacement.write_bytes(path.read_bytes())
                    replacement.replace(path)
                before = path.read_bytes() if path.exists() else b""
                self.invoke(10, 101)
                self.assertGreater(path.stat().st_size, len(before))
                self.assertEqual(self.percentages()[-1], 10)

    def test_damaged_or_legacy_cache_does_not_suppress_reading(self):
        self.invoke(10, 100)
        cache = self.home / "accounts-claude.last"
        state = json.loads(cache.read_bytes())
        account, last = next(iter(state.items()))
        for damaged in (b"{", b"[]", json.dumps({account: last[:2]}).encode(),
                        json.dumps({account: [last[0], 100, [True, 0, 0]]}).encode()):
            with self.subTest(damaged=damaged):
                cache.write_bytes(damaged)
                before = len(self.percentages())
                self.invoke(10, 101)
                self.assertEqual(len(self.percentages()), before + 1)

    def test_fresh_cache_heartbeat_and_backward_clock_for_both_providers(self):
        payloads = {"claude": {"rate_limits": {"five_hour": {"used_percentage": 10}}},
                    "agy": {"quota": {"gemini": {"remaining_fraction": .9}}}}
        for provider, payload in payloads.items():
            with self.subTest(provider=provider):
                for now in (100, 100, 159, 160, 159):
                    self.observer.main(provider, io.BytesIO(json.dumps(payload).encode()),
                        {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: now)
                path = self.home / ("inbox/accounts-%s.jsonl" % provider)
                self.assertEqual([json.loads(row)["ts"] for row in path.read_bytes().splitlines()],
                                 [100, 160, 159])

    def test_deeply_damaged_cache_does_not_lose_changed_reading(self):
        self.invoke(10, 100)
        damaged = b"[" * 2000 + b"0" + b"]" * 2000
        (self.home / "accounts-claude.last").write_bytes(damaged)
        loads = json.loads
        def read(value, *args, **kwargs):
            # Older supported parsers hit their recursion ceiling here; newer
            # parsers may be iterative. Keep that failure portable and explicit.
            if value == damaged:
                raise RecursionError("fixture parser ceiling")
            return loads(value, *args, **kwargs)
        with patch.object(self.observer.json, "loads", side_effect=read):
            self.invoke(85, 101)
        self.assertEqual(self.percentages(), [10, 85])

    def test_timeout_fallback_keeps_cache_and_real_revert(self):
        self.invoke(10, 100)
        cache = self.home / "accounts-claude.last"
        before = cache.read_bytes()
        elapsed, sleeps = [0.0], []
        def sleep(delay):
            self.assertGreater(delay, 0)
            sleeps.append(delay)
            elapsed[0] += delay
        with cache.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with patch.object(self.observer.time, "monotonic", side_effect=lambda: elapsed[0]), \
                    patch.object(self.observer.time, "sleep", side_effect=sleep):
                self.invoke(85, 101)
            self.assertEqual(cache.read_bytes(), before)
        self.assertTrue(sleeps, "cache lock was not retried")
        self.assertAlmostEqual(elapsed[0], 2.0)
        self.assertEqual(self.percentages(), [10, 85])
        self.invoke(10, 102)
        self.assertEqual(self.percentages(), [10, 85, 10])

    def test_lock_becomes_available_within_budget(self):
        self.invoke(10, 100)
        cache = self.home / "accounts-claude.last"
        elapsed, sleeps = [0.0], []
        with cache.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            def sleep(delay):
                sleeps.append(delay)
                elapsed[0] += delay
                fcntl.flock(lock, fcntl.LOCK_UN)
            with patch.object(self.observer.time, "monotonic", side_effect=lambda: elapsed[0]), \
                    patch.object(self.observer.time, "sleep", side_effect=sleep):
                self.invoke(85, 101)
        self.assertTrue(sleeps, "cache lock was not retried")
        self.assertLess(elapsed[0], 2)
        self.invoke(85, 102)
        self.assertEqual(self.percentages(), [10, 85])

    def test_replaced_cache_is_retried_once_before_use(self):
        self._replace_cache_on_lock(1)

    def test_repeatedly_replaced_cache_falls_back_after_one_retry(self):
        self._replace_cache_on_lock(2)

    def _replace_cache_on_lock(self, replacements):
        self.invoke(10, 100)
        cache = self.home / "accounts-claude.last"
        real_flock = fcntl.flock
        replaced = []
        def flock(descriptor, operation):
            result = real_flock(descriptor, operation)
            if (operation & fcntl.LOCK_EX and len(replaced) < replacements
                    and os.fstat(descriptor).st_ino == cache.stat().st_ino):
                replacement = cache.with_name("replacement")
                replacement.write_bytes(b"{}")
                replacement.chmod(0o600)
                replacement.replace(cache)
                replaced.append(True)
            return result
        with patch.object(self.observer.fcntl, "flock", side_effect=flock):
            self.invoke(10, 101)
        self.assertEqual(len(replaced), replacements)
        self.assertEqual(self.percentages(), [10, 10])
        if replacements == 2:
            self.assertEqual(cache.read_bytes(), b"{}")
            self.invoke(10, 102)
            self.assertEqual(self.percentages(), [10, 10, 10])
        else:
            self.invoke(10, 102)
            self.assertEqual(self.percentages(), [10, 10])

    def test_equal_timestamp_interleave_loses_revert(self):
        append = self.observer._append
        nested = [False]
        def interleave(*args):
            result = append(*args)
            if not nested[0]:
                nested[0] = True
                self.invoke(85, 100)
            return result
        with patch.object(self.observer, "_append", side_effect=interleave):
            self.invoke(10, 100)
        self.invoke(10, 101)
        self.assertEqual(self.percentages(), [10, 85, 10])

    def test_unlinked_inode_interleave_loses_revert(self):
        self.invoke(10, 100)
        append = self.observer._append
        nested = [False]
        def interleave(*args):
            if not nested[0]:
                nested[0] = True
                (self.home / "accounts-claude.last").unlink()
                self.invoke(95, 102)
            return append(*args)
        with patch.object(self.observer, "_append", side_effect=interleave):
            self.invoke(85, 103)
        self.invoke(95, 104)
        self.assertEqual(self.percentages(), [10, 95, 85, 95])

    def test_fallback_without_invalidation_loses_revert(self):
        self.invoke(10, 100)
        data = self.observer._metadata("claude", {"rate_limits": {"five_hour": {"used_percentage": 85}}}, 101)
        raw = (json.dumps(dict(v=1, kind="accounts.reading", ts=101, data=data)) + "\n").encode()
        self.assertTrue(self.observer._append(self.home, "claude", raw))
        self.invoke(10, 102)
        self.assertEqual(self.percentages(), [10, 85, 10])


if __name__ == "__main__":
    unittest.main()
