"""Invented Codex rollouts; no real harness files or subprocess readers."""
from contextlib import ExitStack, redirect_stderr
import errno
import io
import json
import os
import stat
import subprocess
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe
from tests.test_collector_run import FakeClock


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


def line(value):
    return (json.dumps(value) + "\n").encode("utf-8")


def meta(**overrides):
    payload = dict(id="synthetic-a", cli_version="0.synthetic")
    payload.update(overrides)
    return dict(type="session_meta", payload=payload)


def usage(total, **overrides):
    payload = dict(type="token_count", info=dict(
        total_token_usage=dict(total_tokens=total, input_tokens=total - 2, output_tokens=2),
        model_context_window=4096, last_token_usage=dict(input_tokens=7)),
        rate_limits=dict(primary=dict(used_percent=12.5, window_minutes=60, resets_at=2000),
                         secondary=dict(used_percent=20, window_minutes=120, resets_at=3000)))
    payload.update(overrides)
    return dict(type="event_msg", payload=payload)


class CodexRolloutTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.root = self.home / "rollouts"
        self.clock = FakeClock()

    def rollout(self, values=(), relative="2026/01/01/rollout-a.jsonl"):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"".join(line(value) for value in values))
        os.utime(path, (self.clock.wall(), self.clock.wall()))
        return path

    def adapter(self):
        self.assertTrue(hasattr(self.collector, "CodexRollouts"), "Codex rollout adapter is not implemented")
        return self.collector.CodexRollouts(self.root, mono=self.clock.mono)

    def events(self):
        return [json.loads(raw) for path in sorted((self.home / "spool").glob("seg-*.jsonl"))
                for raw in path.read_bytes().splitlines()]

    def poll(self, adapter, writer):
        adapter.poll(writer, self.clock.wall())

    def append(self, path, *values):
        with open(path, "ab") as stream:
            stream.write(b"".join(line(value) for value in values))

    def test_bad_file_errors_preserve_checkpoints_and_other_file_lifecycle(self):
        cases = ("permission", "symlink", "fstat", "read", "value", "unicode", "recursion")
        parent = self.home
        for label in cases:
            with self.subTest(case=label):
                self.home = parent / label
                self.config()
                self.root = self.home / "rollouts"
                bad = self.rollout([meta(id="synthetic-b")], "2026/01/01/rollout-%s-z.jsonl" % label)
                good = self.rollout([meta()], "2026/01/01/rollout-%s-a.jsonl" % label)
                writer, adapter = self.spool(), self.adapter()
                self.poll(adapter, writer)
                bad_name = bad.relative_to(self.root).as_posix()
                good_name = good.relative_to(self.root).as_posix()
                saved = dict(writer.state["codex"][bad_name])
                writer.state["codex"]["gone"] = dict(saved)
                before = len(self.events())
                # Make the failing candidate run before the valid candidate.
                os.utime(bad, (1001, 1001))
                started = dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a"))
                self.append(good, started)
                self.append(bad, dict(type="response_item", payload={}), started)
                checkpoint = saved["offset"] + len(line(dict(type="response_item", payload={})))
                inode = bad.stat().st_ino
                original_open, fstat, fdopen, mapping = os.open, os.fstat, os.fdopen, adapter._map

                def open_file(path, *args, **kwargs):
                    if path == bad:
                        if label == "permission":
                            raise PermissionError(errno.EACCES, "private-error-sentinel")
                        if label == "symlink" and not bad.is_symlink():
                            bad.unlink()
                            bad.symlink_to(good)
                    return original_open(path, *args, **kwargs)

                def stat_file(descriptor):
                    info = fstat(descriptor)
                    if info.st_ino == inode and label == "fstat":
                        raise OSError("private-stat-sentinel")
                    return info

                def read_file(descriptor, *args, **kwargs):
                    stream = fdopen(descriptor, *args, **kwargs)
                    if fstat(descriptor).st_ino == inode and label == "read":
                        read = stream.readline

                        def unreadable(size):
                            if stream.tell() >= checkpoint:
                                raise OSError("private-read-sentinel")
                            return read(size)

                        stream.readline = unreadable
                    return stream

                def map_line(value, state):
                    if state["session_id"] == "synthetic-b" and value.get("type") == "event_msg":
                        errors = dict(value=ValueError, unicode=UnicodeError, recursion=RecursionError)
                        if label in errors:
                            raise errors[label]("private-map-sentinel")
                    return mapping(value, state)

                if label == "permission":
                    bad.chmod(0o000)
                with ExitStack() as stack:
                    err = stack.enter_context(redirect_stderr(io.StringIO()))
                    stack.enter_context(patch.object(os, "open", side_effect=open_file))
                    stack.enter_context(patch.object(os, "fstat", side_effect=stat_file))
                    stack.enter_context(patch.object(os, "fdopen", side_effect=read_file))
                    stack.enter_context(patch.object(adapter, "_map", side_effect=map_line))
                    self.poll(adapter, writer)
                expected = dict(saved)
                if label in ("read", "value", "unicode", "recursion"):
                    expected["offset"] = checkpoint
                self.assertEqual(writer.state["codex"][bad_name], expected)
                self.assertNotIn("gone", writer.state["codex"])
                self.assertEqual(writer.state["codex"][good_name]["offset"], good.stat().st_size)
                self.assertEqual([event["kind"] for event in self.events()[before:]], ["turn.start"])
                error_type = dict(permission="PermissionError", symlink="OSError", fstat="OSError",
                                  read="OSError", value="ValueError", unicode="UnicodeError",
                                  recursion="RecursionError")[label]
                self.assertEqual(err.getvalue(), "codex-rollout %s\n" % error_type)
                self.assertEqual(json.loads((self.home / "state.json").read_text())["codex"],
                                 writer.state["codex"])
                self.assertNotIn("private-", json.dumps(self.events()) + err.getvalue()
                                 + (self.home / "state.json").read_text())
                bad.chmod(0o600)
                bad.unlink()
                good.unlink()
                writer.close()

    def test_unreadable_and_swapped_first_seen_files_do_not_prevent_valid_session_start(self):
        bad = self.rollout([meta(id="synthetic-b")], "2026/01/01/rollout-z.jsonl")
        swapped = self.rollout([meta(id="synthetic-c")], "2026/01/01/rollout-y.jsonl")
        good = self.rollout([meta()])
        bad.chmod(0o000)
        writer, adapter, original = self.spool(), self.adapter(), os.open

        def open_file(path, *args, **kwargs):
            if path == bad:
                raise PermissionError("private-open-sentinel")
            if path == swapped:
                swapped.unlink()
                swapped.symlink_to(good)
            return original(path, *args, **kwargs)

        with ExitStack() as stack:
            err = stack.enter_context(redirect_stderr(io.StringIO()))
            stack.enter_context(patch.object(os, "open", side_effect=open_file))
            self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start"])
        self.assertEqual(sorted(err.getvalue().splitlines()),
                         ["codex-rollout OSError", "codex-rollout PermissionError"])
        self.assertEqual(json.loads((self.home / "state.json").read_text()), writer.state)
        self.append(good, dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a")))
        # Remove the synthetic bad candidates before checking the valid tail.
        bad.chmod(0o600)
        bad.unlink()
        swapped.unlink()
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start", "turn.start"])

    def test_c4b_poll_never_spawns_subprocesses(self):
        with ExitStack() as stack:
            runners = [stack.enter_context(patch.object(subprocess, name,
                       side_effect=AssertionError("no subprocess"))) for name in ("run", "Popen")]
            self.rollout([meta()])
            self.poll(self.adapter(), self.spool())
            for runner in runners:
                runner.assert_not_called()

    def test_long_cli_versions_are_omitted_without_losing_session_or_turns(self):
        writer, adapter = self.spool(), self.adapter()
        for size in (1000, 300000):
            with self.subTest(size=size):
                version = "v" * size
                path = self.rollout([meta(cli_version=version)],
                                    "2026/01/01/rollout-%s.jsonl" % size)
                before = len(self.events())
                self.poll(adapter, writer)
                self.assertEqual(len(self.events()), before + 1)
                event = self.events()[-1]
                self.assertEqual(event["kind"], "session.start")
                self.assertEqual(event["source"], dict(adapter="codex-rollout", version=""))
                self.assertEqual(event["data"]["version"], "")
                self.assertLess(len(line(event)), 262144)
                self.append(path, dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a")))
                self.poll(adapter, writer)
                self.assertEqual(self.events()[-1]["kind"], "turn.start")
                self.assertEqual(self.events()[-1]["source"]["version"], "")

    def test_shorter_rewritten_rollout_is_first_seen_again(self):
        writer, adapter = self.spool(), self.adapter()
        for unsupported in (False, True):
            with self.subTest(unsupported=unsupported):
                ignored = dict(type="response_item", payload=dict(padding="x" * 2000))
                path = self.rollout([ignored] if unsupported else [meta(), ignored, usage(10)],
                                    "2026/01/01/rollout-%s.jsonl" % unsupported)
                self.poll(adapter, writer)
                name = path.relative_to(self.root).as_posix()
                offset = writer.state["codex"][name]["offset"]
                started = dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-new"))
                path.write_bytes(line(meta(id="synthetic-new", cli_version="new-version")) + line(started))
                self.assertLess(path.stat().st_size, offset)
                before = len(self.events())
                self.poll(adapter, writer)
                self.assertEqual([event["kind"] for event in self.events()[before:]], ["session.start"])
                self.assertEqual(self.events()[-1]["data"],
                                 dict(harness="codex", session_id="synthetic-new", version="new-version"))
                state = writer.state["codex"][name]
                self.assertEqual(state, dict(offset=path.stat().st_size, session_id="synthetic-new",
                                 version="new-version", unsupported=False, last_usage_ts=None, pending_usage=None))
                self.append(path, started)
                self.poll(adapter, writer)
                self.assertEqual(self.events()[-1]["kind"], "turn.start")
                self.assertEqual(self.events()[-1]["data"]["session_id"], "synthetic-new")
                self.assertEqual(json.loads((self.home / "state.json").read_text())["codex"],
                                 writer.state["codex"])

    def test_empty_partial_then_complete_metadata_emits_exactly_one_start(self):
        path = self.rollout()
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        path.write_bytes(line(meta())[:-1])
        self.poll(adapter, writer)
        self.assertEqual(self.events(), [])
        with open(path, "ab") as stream:
            stream.write(b"\n")
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start"])
        self.assertEqual(self.events()[0]["data"],
                         dict(harness="codex", session_id="synthetic-a", version="0.synthetic"))
        self.assertEqual(self.events()[0]["source"],
                         dict(adapter="codex-rollout", version="0.synthetic"))

    def test_restart_preserves_offset_over_ignored_lines_and_never_repeats_start(self):
        path = self.rollout([meta(), dict(type="response_item", payload={})])
        writer = self.spool()
        self.poll(self.adapter(), writer)
        self.assertEqual(writer.state["codex"][str(path.relative_to(self.root))]["offset"], path.stat().st_size)
        self.append(path, dict(type="turn_context", payload={}), dict(type="unknown"))
        self.poll(self.adapter(), writer)
        self.assertEqual(writer.state["codex"][str(path.relative_to(self.root))]["offset"], path.stat().st_size)
        before = self.events()
        writer.close()
        writer = self.spool()
        self.poll(self.adapter(), writer)
        self.assertEqual(self.events(), before)
        self.assertEqual(json.loads((self.home / "state.json").read_text())["codex"], writer.state["codex"])

    def test_complete_bad_first_line_is_unsupported_once_even_after_restart(self):
        values = [dict(type="response_item", payload={}), {}, [],
                  dict(type="session_meta", payload=dict(id=1, cli_version="x")),
                  dict(type="session_meta", payload=dict(id="synthetic-a", cli_version=False))]
        for index, value in enumerate(values):
            self.rollout([value, meta()], "2026/01/01/rollout-%s.jsonl" % index)
        path = self.rollout(relative="2026/01/01/rollout-bad.jsonl")
        path.write_bytes(b"{bad-json}\n")
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        before = self.events()
        self.assertEqual(len(before), 6)
        for event in before:
            self.assertEqual(event["kind"], "adapter.unsupported")
            self.assertEqual(event["data"], dict(adapter="codex-rollout", reason="first line not session_meta"))
        writer.close()
        self.poll(self.adapter(), self.spool())
        self.assertEqual(self.events(), before)

    def test_missing_root_is_idle_without_creating_it(self):
        writer = self.spool()
        self.poll(self.adapter(), writer)
        self.assertEqual(self.events(), [])
        self.assertFalse(self.root.exists())

    def test_first_sight_emits_only_start_and_newest_usage_then_tails_new_events(self):
        started = dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a"))
        complete = dict(type="event_msg", payload=dict(type="task_complete", turn_id="turn-a", duration_ms=17))
        compacted = dict(type="compacted", payload=dict(window_number=2))
        path = self.rollout([meta(), usage(10), started, complete, compacted, usage(20)])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start", "token.usage"])
        self.assertEqual(self.events()[1]["data"], dict(
            harness="codex", session_id="synthetic-a", total_tokens=20, input_tokens=18,
            output_tokens=2, context_window=4096, last_input_tokens=7, observed_at=None,
            rate_limits=dict(primary=dict(used_percent=12.5, window_minutes=60, resets_at=2000),
                             secondary=dict(used_percent=20, window_minutes=120, resets_at=3000))))
        self.append(path, started, complete, compacted, dict(type="turn_context", payload={}),
                    dict(type="response_item", payload={}))
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "token.usage", "turn.start", "turn.end", "compaction"])
        self.assertEqual([event["data"] for event in self.events()[2:]], [
            dict(harness="codex", session_id="synthetic-a", turn_id="turn-a"),
            dict(harness="codex", session_id="synthetic-a", turn_id="turn-a", duration_ms=17),
            dict(harness="codex", session_id="synthetic-a", window_number=2)])
        self.assertTrue(all(event["source"] == dict(adapter="codex-rollout", version="0.synthetic")
                            for event in self.events()))

    def test_usage_throttle_keeps_newest_pending_and_flushes_without_new_lines_after_restart(self):
        path = self.rollout([meta(), usage(10)])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.clock.elapsed = 1
        self.append(path, usage(20), usage(30))
        self.poll(adapter, writer)
        self.clock.elapsed = 9
        self.append(path, usage(40))
        self.poll(adapter, writer)
        self.assertEqual([event["data"].get("total_tokens") for event in self.events()], [None, 10])
        state = writer.state["codex"][str(path.relative_to(self.root))]
        self.assertEqual(state["pending_usage"]["total_tokens"], 40)
        self.assertEqual(state["last_usage_ts"], 1000.0)
        writer.close()
        writer = self.spool()
        self.clock.elapsed = 10
        self.poll(self.adapter(), writer)
        self.poll(self.adapter(), writer)
        self.assertEqual([event["data"].get("total_tokens") for event in self.events()], [None, 10, 40])
        state = writer.state["codex"][str(path.relative_to(self.root))]
        self.assertIsNone(state["pending_usage"])
        self.assertEqual(state["last_usage_ts"], 1010.0)

    def test_tail_partial_line_and_ignored_lines_advance_only_when_complete(self):
        path = self.rollout([meta()])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        offset = path.stat().st_size
        raw = line(dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a")))
        with open(path, "ab") as stream:
            stream.write(raw[:-1])
        self.poll(adapter, writer)
        self.assertEqual(writer.state["codex"][str(path.relative_to(self.root))]["offset"], offset)
        with open(path, "ab") as stream:
            stream.write(b"\n{bad-json}\n")
        self.append(path, dict(type="response_item", payload={}))
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start", "turn.start"])
        self.assertEqual(writer.state["codex"][str(path.relative_to(self.root))]["offset"], path.stat().st_size)

    def test_usage_copies_only_correctly_typed_optional_fields(self):
        path = self.rollout([meta(), usage(10, info=dict(
            total_token_usage=dict(total_tokens=True, input_tokens="12", output_tokens=3),
            model_context_window=2.5, last_token_usage=dict(input_tokens=False)),
            rate_limits=dict(primary=dict(used_percent=True, window_minutes=1.5, resets_at=99),
                             secondary=dict(used_percent=float("inf")), extra=dict(used_percent=1)))])
        # Exponent overflow is valid JSON syntax but not a finite number.
        path.write_bytes(path.read_bytes().replace(b"Infinity", b"1e999"))
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.assertEqual(self.events()[-1]["data"], dict(
            harness="codex", session_id="synthetic-a", output_tokens=3, observed_at=None,
            rate_limits=dict(primary=dict(resets_at=99), secondary={})))
        self.clock.elapsed = 10
        for malformed in (None, [], "wrong", 1):
            self.append(path, usage(10, info=malformed, rate_limits=malformed))
        self.poll(adapter, writer)
        self.assertEqual(self.events()[-1]["data"], dict(harness="codex", session_id="synthetic-a", observed_at=None))

    def test_leak_allowlist_excludes_all_content_fields_from_events_state_and_stderr(self):
        sentinels = ["private-field-%s" % index for index in range(10)]
        metadata = meta(base_instructions=dict(text=sentinels[0]), cwd=sentinels[1],
                        git=dict(repository_url=sentinels[2]), creator_user_id=sentinels[3],
                        creator_account_id=sentinels[4])
        path = self.rollout([metadata])
        adapter, writer, err = self.adapter(), self.spool(), io.StringIO()
        with redirect_stderr(err):
            self.poll(adapter, writer)
            self.append(path,
                        dict(type="event_msg", payload=dict(type="task_complete", turn_id="turn-a",
                             duration_ms=17, last_agent_message=sentinels[5], message=sentinels[6])),
                        dict(type="response_item", payload=dict(content=sentinels[7])),
                        dict(type="compacted", payload=dict(window_number=2, message=sentinels[8])),
                        dict(type="turn_context", payload=dict(message=sentinels[9])), usage(10))
            self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "turn.end", "compaction", "token.usage"])
        captured = json.dumps(self.events()) + (self.home / "state.json").read_text() + err.getvalue()
        for sentinel in sentinels:
            self.assertNotIn(sentinel, captured)
        self.assertEqual(err.getvalue(), "")

    def test_three_mib_line_is_discarded_in_bounded_chunks_and_following_line_is_read(self):
        path = self.rollout([meta()])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        with open(path, "ab") as stream:
            stream.write(b"x" * (3 * 1048576) + b"\n")
        self.append(path, dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a")))
        fdopen, reads = self.collector.os.fdopen, []
        case = self

        class BoundedReader:
            def __init__(self, stream):
                self.stream = stream

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return self.stream.__exit__(*args)

            def __getattr__(self, name):
                return getattr(self.stream, name)

            def read(self, *args):
                case.fail("rollout reads must use bounded readline")

            def readline(self, size=-1):
                case.assertEqual(size, 1048577)
                raw = self.stream.readline(size)
                reads.append(len(raw))
                return raw

        def guarded(descriptor, mode, **options):
            stream = fdopen(descriptor, mode, **options)
            return BoundedReader(stream) if mode == "rb" else stream

        with patch.object(self.collector.os, "fdopen", side_effect=guarded):
            self.poll(adapter, writer)
        self.assertGreaterEqual(len(reads), 5)
        self.assertLessEqual(max(reads), 1048577)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "adapter.unsupported", "turn.start"])
        self.assertEqual(self.events()[1]["data"], dict(adapter="codex-rollout", reason="line too long"))
        self.assertEqual(writer.state["codex"][str(path.relative_to(self.root))]["offset"], path.stat().st_size)
        writer.close()
        writer = self.spool()
        with open(path, "ab") as stream:
            stream.write(b"y" * (1048576 + 1) + b"\n")
        self.append(path, dict(type="compacted", payload=dict(window_number=3)))
        self.poll(self.adapter(), writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "adapter.unsupported", "turn.start", "compaction"])

    def test_partial_oversized_line_retains_offset_until_newline_and_does_not_repeat_warning(self):
        path = self.rollout([meta()])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        before = path.stat().st_size
        with open(path, "ab") as stream:
            stream.write(b"x" * (1048576 + 1))
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.assertEqual(writer.state["codex"][str(path.relative_to(self.root))]["offset"], before)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start", "adapter.unsupported"])
        with open(path, "ab") as stream:
            stream.write(b"\n")
        self.append(path, dict(type="compacted", payload=dict(window_number=3)))
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "adapter.unsupported", "compaction"])

    def test_line_limit_is_inclusive_and_oversized_first_line_is_rejected_once(self):
        path = self.rollout([meta()])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        prefix, suffix = b'{"type":"response_item","padding":"', b'"}\n'
        with open(path, "ab") as stream:
            stream.write(prefix + b"x" * (1048576 - len(prefix) - len(suffix)) + suffix)
        self.append(path, dict(type="compacted", payload=dict(window_number=1)))
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()], ["session.start", "compaction"])
        bad = self.rollout(relative="2026/01/01/rollout-bad.jsonl")
        bad.write_bytes(b"x" * (1048576 + 1) + b"\n" + line(meta()))
        self.poll(adapter, writer)
        self.poll(adapter, writer)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "compaction", "adapter.unsupported"])
        self.assertEqual(self.events()[-1]["data"]["reason"], "line too long")

    def test_post_open_regular_check_and_vanished_candidate_are_skipped(self):
        # Coverage: both branches already exist; no new production behavior.
        changed = self.rollout([meta()], "2026/01/01/rollout-changed.jsonl")
        vanished = self.rollout([meta()], "2026/01/01/rollout-vanished.jsonl")
        adapter, writer = self.adapter(), self.spool()
        original_open, original_stat = os.open, os.fstat
        inode = changed.stat().st_ino

        def disappearing(path, *args, **kwargs):
            if path == vanished:
                vanished.unlink()
            return original_open(path, *args, **kwargs)

        def changed_type(descriptor):
            info = original_stat(descriptor)
            if info.st_ino == inode:
                values = list(info)
                values[0] = stat.S_IFIFO | 0o600
                return os.stat_result(values)
            return info

        with ExitStack() as stack:
            stack.enter_context(patch.object(self.collector.os, "open", side_effect=disappearing))
            stack.enter_context(patch.object(self.collector.os, "fstat", side_effect=changed_type))
            self.poll(adapter, writer)
        self.assertEqual(self.events(), [])
        self.assertEqual(writer.state["codex"], {})

    def test_state_is_updated_before_reporting_emit_and_ignored_offsets_are_saved(self):
        # Coverage of the state-before-emit contract on existing mappings.
        path = self.rollout([meta(), usage(10)])
        adapter, writer = self.adapter(), self.spool()
        emit = writer.emit

        def inspect(kind, data, *args, **kwargs):
            state = writer.state["codex"][str(path.relative_to(self.root))]
            self.assertGreater(state["offset"], 0)
            self.assertEqual(state["session_id"], "synthetic-a")
            self.assertEqual(state["version"], "0.synthetic")
            if kind == "token.usage":
                self.assertEqual(state["last_usage_ts"], self.clock.wall())
                self.assertIsNone(state["pending_usage"])
            if kind == "adapter.unsupported":
                self.assertEqual(state["unsupported"], "line too long")
            return emit(kind, data, *args, **kwargs)

        with patch.object(writer, "emit", side_effect=inspect):
            self.poll(adapter, writer)
            self.append(path, dict(type="event_msg", payload=dict(type="task_started", turn_id="turn-a")))
            with open(path, "ab") as stream:
                stream.write(b"x" * (1048576 + 1) + b"\n")
            self.poll(adapter, writer)
        self.append(path, dict(type="response_item", payload={}))
        self.poll(adapter, writer)
        saved = json.loads((self.home / "state.json").read_text())["codex"]
        self.assertEqual(saved[str(path.relative_to(self.root))]["offset"], path.stat().st_size)

    def test_usage_throttle_is_per_file_and_mistyped_turns_are_ignored(self):
        # Coverage of existing type guards and independent per-file timestamps.
        first = self.rollout([meta(), usage(10)])
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.clock.elapsed = 1
        self.append(first, usage(20),
                    dict(type="event_msg", payload=dict(type="task_started", turn_id=1)),
                    dict(type="event_msg", payload=dict(type="task_complete", turn_id="turn-a", duration_ms=True)),
                    dict(type="compacted", payload=dict(window_number=False)),
                    dict(type="event_msg", payload=[]))
        self.rollout([meta(id="synthetic-b"), usage(30)], "2026/01/01/rollout-b.jsonl")
        self.poll(adapter, writer)
        self.assertEqual([(event["data"]["session_id"], event["data"]["total_tokens"])
                          for event in self.events() if event["kind"] == "token.usage"],
                         [("synthetic-a", 10), ("synthetic-b", 30)])
        self.assertEqual([event["kind"] for event in self.events()],
                         ["session.start", "token.usage", "session.start", "token.usage"])

    def test_newest_fifty_recent_matching_regular_files_and_state_pruning(self):
        paths = []
        for index in range(52):
            path = self.rollout([meta(id="synthetic-%s" % index)],
                                "2026/01/01/rollout-%02d.jsonl" % index)
            os.utime(path, (900 + index, 900 + index))
            paths.append(path)
        old = self.rollout([meta(id="synthetic-old")], "2026/01/01/rollout-old.jsonl")
        os.utime(old, (self.clock.wall() - 86401, self.clock.wall() - 86401))
        self.rollout([meta()], "2026/1/01/rollout-bad.jsonl")
        self.rollout([meta()], "2026/01/01/other.jsonl")
        self.rollout([meta()], "2026/01/01/nested/rollout-bad.jsonl")
        (paths[0].parent / "rollout-directory.jsonl").mkdir()
        (paths[0].parent / "rollout-link.jsonl").symlink_to(paths[-1])
        os.mkfifo(paths[0].parent / "rollout-pipe.jsonl")
        adapter, writer = self.adapter(), self.spool()
        self.poll(adapter, writer)
        self.assertEqual([event["data"]["session_id"] for event in self.events()],
                         ["synthetic-%s" % index for index in range(51, 1, -1)])
        self.assertEqual(len(writer.state["codex"]), 50)
        paths[-1].unlink()
        os.utime(paths[-2], (self.clock.wall() - 86401, self.clock.wall() - 86401))
        self.poll(adapter, writer)
        self.assertEqual([event["data"]["session_id"] for event in self.events()][-2:],
                         ["synthetic-1", "synthetic-0"])
        self.assertEqual(set(writer.state["codex"]),
                         {"2026/01/01/rollout-%02d.jsonl" % index for index in range(50)})
        self.assertEqual(json.loads((self.home / "state.json").read_text())["codex"], writer.state["codex"])

    def test_two_loop_run_polls_codex_tree(self):
        self.rollout([meta()])
        result = self.collector.run(
            self.home, fake_probe(), False, self.home / "register", self.root,
            "boot-alpha", lambda pid: None, lambda key: None,
            self.clock.wall, self.clock.mono, self.clock.sleep, max_loops=2, install_signals=False)
        self.assertEqual(result, 0)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["collector.start", "host.sample", "session.start"])

    def test_poll_exception_is_sanitized_and_other_adapters_and_sampler_continue(self):
        self.config(sample_interval=15)
        self.rollout([meta()])
        adapter_class = type(self.adapter())
        real_poll, attempts = adapter_class.poll, []

        def flaky(adapter, spool, now):
            attempts.append(now)
            if len(attempts) == 1:
                raise RuntimeError("private-error-sentinel")
            real_poll(adapter, spool, now)

        register_dir = self.home / "register"
        register_dir.mkdir()
        (register_dir / "101.json").write_text(json.dumps(dict(pid=101, sessionId="synthetic-b", status="idle")))
        err = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(redirect_stderr(err))
            stack.enter_context(patch.object(adapter_class, "poll", flaky))
            result = self.collector.run(
                self.home, fake_probe(), False, register_dir, self.root,
                "boot-alpha", lambda pid: "start-a", lambda key: None,
                self.clock.wall, self.clock.mono, self.clock.sleep, max_loops=17, install_signals=False)
        self.assertEqual(result, 0)
        self.assertEqual(attempts[:2], [1000.0, 1002.0])
        self.assertEqual(len(attempts), 16)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["collector.start", "host.sample", "session.start", "session.start",
                          "host.sample", "host.sample", "heartbeat"])
        self.assertEqual(err.getvalue(), "codex-rollout RuntimeError\n")
        self.assertNotIn("private-error-sentinel", json.dumps(self.events()) + err.getvalue())

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


if __name__ == "__main__":
    unittest.main()
