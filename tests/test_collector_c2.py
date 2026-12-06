"""C2 review regressions, using only invented spool metadata."""
from collections import Counter
from contextlib import ExitStack
import io
import json
import subprocess
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class ReviewCorrections(CollectorCase):
    def read(self):
        out, err = io.StringIO(), io.StringIO()
        code = self.collector.read_command("read 0", self.home, out, err, 1000)
        return code, out.getvalue(), err.getvalue()

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])

    def test_last_input_tokens_retains_only_nonbool_integers(self):
        self.config()
        writer = self.spool()
        for value in (17, 0, True, 2.5, "17", None):
            writer.emit("token.usage", {"harness": "codex", "last_input_tokens": value}, 1, 2)
        code, output, err = self.read()
        self.assertEqual((code, err), (0, ""))
        data = [json.loads(line)["data"] for line in output.splitlines()[1:]]
        self.assertEqual(data, [{"harness": "codex", "last_input_tokens": 17},
                                {"harness": "codex", "last_input_tokens": 0}] +
                               [{"harness": "codex"}] * 4)

    def test_each_segment_line_is_parsed_at_most_once_per_reply(self):
        self.config(max_segment_bytes=1)
        writer = self.spool()
        for sequence in range(3):
            writer.emit("heartbeat", {}, 1, 2)
        # Force the header to visit more than the newest segment.
        newest = writer.folder / "seg-000000000004.jsonl"
        newest.write_bytes(b"broken\n" + b'{"host_seq":4,"epoch":"foreign"}\n')
        parsed = Counter()
        loads = json.loads

        def record(line, *args, **kwargs):
            if isinstance(line, bytes) and line.endswith(b"\n"):
                parsed[line] += 1
            return loads(line, *args, **kwargs)

        with patch.object(json, "loads", side_effect=record):
            code, output, err = self.read()
        self.assertEqual((code, err), (0, ""))
        self.assertEqual([json.loads(line)["host_seq"] for line in output.splitlines()[1:]], [1, 2, 3])
        self.assertEqual(len(parsed), 6)  # state, three events, two bad lines
        self.assertTrue(all(count == 1 for count in parsed.values()), parsed)

    def test_unencodable_boot_state_is_not_initialized_without_writes(self):
        self.config()
        writer = self.spool()
        writer.close()
        state = dict(writer.state, boot_id="\ud800")
        (self.home / "state.json").write_text(json.dumps(state))
        before = self.snapshot()
        self.assertEqual(self.read(), (3, "", "not initialized\n"))
        self.assertEqual(self.snapshot(), before)

    def test_nonobject_config_raises_valueerror(self):
        self.config()
        for value in ([], None, 1, True, "alpha"):
            with self.subTest(value=value):
                (self.home / "config.json").write_text(json.dumps(value))
                with self.assertRaises(ValueError):
                    self.spool()
                self.assertFalse((self.home / "state.json").exists())


if __name__ == "__main__":
    unittest.main()
